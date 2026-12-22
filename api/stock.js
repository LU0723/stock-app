import { parseMisQuote, reconcileQuote, isCurrentTwQuote } from '../src/utils/twQuote.js'
import { TWSE_REQUEST_TIMEOUT_MS } from '../src/utils/twRequest.js'
import { observeMisRequest, misRuntime } from '../server/misTrace.js'

const ENDPOINT = 'https://mis.twse.com.tw/stock/api/getStockInfo.jsp'
const CACHE_MS = 10_000

function describeFailure(error) {
  const status = error.status ?? null
  if (status === 429) return { code: 'rate_limited', status, message: '證交所限制查詢頻率（HTTP 429），稍後重試' }
  if (status === 403) return { code: 'access_denied', status, message: '證交所拒絕存取（HTTP 403），稍後重試' }
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return { code: 'timeout', status, message: `證交所行情請求逾時（${TWSE_REQUEST_TIMEOUT_MS / 1000} 秒），稍後重試` }
  if (status) return { code: 'upstream_http', status, message: `證交所行情服務回應錯誤（HTTP ${status}）` }
  if (error.message === 'invalid_response') return { code: 'invalid_response', status, rtcode: error.rtcode ?? null, message: '證交所回傳非預期行情格式或狀態' }
  if (error instanceof SyntaxError) return { code: 'invalid_json', status, message: '證交所回傳非 JSON 行情資料，無法判定是否拒絕存取' }
  return { code: 'network_error', status, message: '行情伺服器連線證交所失敗，稍後重試' }
}

// Short-lived memory only; no keys, broker login, database or paid host.
export function createStockHandler({ fetchImpl = fetch, now = Date.now } = {}) {
  const cache = new Map(), pending = new Map()
  const markets = new Map()
  let cooldownUntil = 0
  let cooldownError = null
  async function readBatch(symbols, force = false, hints = {}, observation = {}) {
    const profile = observation.profile ?? 'current'
    for (const symbol of symbols) {
      if (cache.has(symbol) && !isCurrentTwQuote(cache.get(symbol), now())) cache.delete(symbol)
    }
    const needed = symbols.filter(s => force || !cache.has(s) || now() - cache.get(s).fetchedAt >= CACHE_MS)
    if (!needed.length) return { cacheHit: true, samples: [] }
    const requestKey = `${profile}:${[...needed].sort().join(',')}`
    if (pending.has(requestKey)) return pending.get(requestKey)
    const startedAt = now()
    const samples = []
    let phase = 'connect'
    const request = (async () => {
      if (now() < cooldownUntil) throw cooldownError
      const routes = Object.fromEntries(needed.map(symbol => [symbol, markets.get(symbol) || hints[symbol]]))
      const signal = AbortSignal.timeout(TWSE_REQUEST_TIMEOUT_MS)
      async function readSource(requested, both = false) {
        phase = 'connect'
        const channels = requested.flatMap(s => s === 't00' ? ['tse_t00.tw']
          : !both && routes[s] ? [`${routes[s]}_${s}.tw`] : [`tse_${s}.tw`, `otc_${s}.tw`])
        const url = new URL(ENDPOINT)
        url.searchParams.set('ex_ch', channels.join('|'))
        url.searchParams.set('json', '1')
        url.searchParams.set('delay', '0')
        const data = await observeMisRequest(async mark => {
          const response = await fetchImpl(url.toString(), {
            headers: profile === 'legacy'
              ? { Referer: 'https://mis.twse.com.tw', 'User-Agent': 'Mozilla/5.0' }
              : { Referer: 'https://mis.twse.com.tw/stock/index.jsp', 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
            signal, ...(profile === 'legacy' ? {} : { cache: 'no-store', redirect: 'error' }),
          })
          mark('fetchHeadersMs')
          phase = 'response'
          if (!response.ok) {
            throw Object.assign(new Error('upstream'), { status: response.status })
          }
          const copy = observation.trace && typeof response.clone === 'function' ? response.clone() : null
          let data
          try { data = await response.json() }
          catch (error) {
            if (error instanceof SyntaxError) {
              mark('bodyReceivedMs')
              if (copy) {
                const text = await copy.text()
                error.invalidResponse = { contentType: response.headers.get('content-type'),
                  characters: text.length, preview: text.slice(0, 220) }
              }
            }
            throw error
          }
          mark('bodyMs')
          if (data.rtcode !== '0000' || !Array.isArray(data.msgArray)) throw Object.assign(new Error('invalid_response'), { rtcode: data.rtcode })
          return data
        }, samples)
        const fetchedAt = now()
        const found = new Set()
        for (const item of data.msgArray) {
          const symbol = String(item.c ?? '')
          if (!requested.includes(symbol)) continue
          found.add(symbol)
          if (['tse', 'otc'].includes(item.ex)) markets.set(symbol, item.ex)
          try {
            const quote = parseMisQuote(item, fetchedAt)
            if (!isCurrentTwQuote(quote, fetchedAt)) continue
            cache.set(symbol, reconcileQuote(cache.get(symbol), quote))
          } catch { /* Empty channel placeholders must not overwrite real quotes. */ }
        }
        return found
      }
      const found = await readSource(needed)
      // Only a valid response missing a routed channel triggers rediscovery.
      // Network failures and access restrictions are never retried here.
      const missingRoutes = needed.filter(symbol => routes[symbol] && !found.has(symbol))
      if (missingRoutes.length) await readSource(missingRoutes, true)
      while (cache.size > 300) cache.delete(cache.keys().next().value)
      while (markets.size > 300) markets.delete(markets.keys().next().value)
      return { cacheHit: false, profile, samples }
    })()
    pending.set(requestKey, request)
    try { return await request } catch (error) {
      if ((error.status === 429 || error.status === 403) && now() >= cooldownUntil) {
        cooldownUntil = now() + 60_000
        cooldownError = error
      }
      console.warn('twse_quote_failure', { ...describeFailure(error), at: new Date(now()).toISOString(),
        elapsedMs: now() - startedAt, phase, symbols: needed, runtime: misRuntime(), transport: samples })
      error.transportSamples = samples
      throw error
    } finally { pending.delete(requestKey) }
  }
  return async function handler(req, res) {
    const startedAt = performance.now()
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Vercel-CDN-Cache-Control', 'no-store')
    if (req.method && req.method !== 'GET') {
      res.setHeader('Allow', 'GET')
      return res.status(405).json({ error: '只支援 GET 請求' })
    }
    const raw = req.query?.symbols
    if (typeof raw !== 'string') return res.status(400).json({ error: '缺少 symbols 參數' })
    const symbols = [...new Set(raw.split(',').map(s => s.trim().toUpperCase()).filter(Boolean))]
      .map(s => s === 'T00' ? 't00' : s)
    if (!symbols.length || symbols.length > 30 || symbols.some(s => s !== 't00' && !/^[0-9]{4,6}[A-Z]?$/.test(s))) {
      return res.status(400).json({ error: '股票代號格式錯誤，單次最多查詢 30 檔' })
    }
    const hints = {}
    if (req.query?.markets !== undefined) {
      if (typeof req.query.markets !== 'string') return res.status(400).json({ error: '市場別格式錯誤' })
      for (const entry of req.query.markets.split(',')) {
        const [symbol, market, extra] = entry.split(':')
        if (!symbols.includes(symbol) || !['tse', 'otc'].includes(market) || extra !== undefined || hints[symbol]) {
          return res.status(400).json({ error: '市場別格式錯誤' })
        }
        hints[symbol] = market
      }
    }
    const groups = [symbols.filter(s => s === 't00'), symbols.filter(s => s !== 't00')].filter(g => g.length)
    const force = req.query?.fresh === '1'
    const trace = req.query?.trace === '1'
    // Historical replay is diagnostic-only. The APP never opts into this mode.
    const profile = trace && req.query?.profile === 'legacy' ? 'legacy' : 'current'
    const results = await Promise.allSettled(groups.map(group => readBatch(group, force, hints, { trace, profile })))
    res.setHeader('Server-Timing', `quotes;dur=${(performance.now() - startedAt).toFixed(1)}`)
    const limited = results.some(r => r.status === 'rejected' && r.reason.status === 429)
    const quotes = {}, errors = {}, diagnostics = {}
    groups.forEach((group, i) => {
      for (const symbol of group) {
        const quote = cache.get(symbol)
        if (quote) quotes[symbol] = quote
        if (results[i].status === 'rejected') {
          const failure = describeFailure(results[i].reason)
          errors[symbol] = failure.message
          diagnostics[symbol] = failure
        } else if (!quote) {
          errors[symbol] = '尚無當日有效報價，請確認代號或等待證交所更新'
          diagnostics[symbol] = { code: 'no_today_quote', status: null }
        }
      }
    })
    if (limited) res.setHeader('Retry-After', '60')
    if (!force && !trace && Object.keys(quotes).length === symbols.length && !Object.keys(errors).length) {
      res.setHeader('Vercel-CDN-Cache-Control', 'public, s-maxage=5, stale-while-revalidate=15')
    }
    return res.status(Object.keys(quotes).length ? 200 : limited ? 429 : 502)
      .json({ quotes, errors, diagnostics, retryAfterSeconds: now() < cooldownUntil ? Math.ceil((cooldownUntil - now()) / 1000) : 0,
        ...(trace ? { telemetry: { runtime: misRuntime(), groups: groups.map((symbols, i) => ({ symbols,
          ...(results[i].status === 'fulfilled' ? results[i].value
            : { profile, samples: results[i].reason.transportSamples ?? [],
              invalidResponse: results[i].reason.invalidResponse }) })) } } : {}) })
  }
}

export default createStockHandler()
