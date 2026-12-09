import { parseMisQuote, reconcileQuote } from '../src/utils/twQuote.js'

const ENDPOINT = 'https://mis.twse.com.tw/stock/api/getStockInfo.jsp'
const CACHE_MS = 5_000

// Short-lived memory only; no keys, broker login, database or paid host.
export function createStockHandler({ fetchImpl = fetch, now = Date.now } = {}) {
  const cache = new Map(), pending = new Map()
  let cooldownUntil = 0
  async function readBatch(symbols, force = false) {
    const needed = symbols.filter(s => force || !cache.has(s) || now() - cache.get(s).fetchedAt >= CACHE_MS)
    if (!needed.length) return
    const requestKey = [...needed].sort().join(',')
    if (pending.has(requestKey)) return pending.get(requestKey)
    const request = (async () => {
      if (now() < cooldownUntil) throw Object.assign(new Error('cooldown'), { status: 429 })
      const channels = needed.flatMap(s => s === 't00' ? ['tse_t00.tw'] : [`tse_${s}.tw`, `otc_${s}.tw`])
      const url = new URL(ENDPOINT)
      url.searchParams.set('ex_ch', channels.join('|'))
      url.searchParams.set('json', '1')
      url.searchParams.set('delay', '0')
      url.searchParams.set('_', String(now()))
      const response = await fetchImpl(url.toString(), {
        headers: { Referer: 'https://mis.twse.com.tw/stock/index.jsp', 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
        signal: AbortSignal.timeout(5000), cache: 'no-store', redirect: 'error',
      })
      if (!response.ok) {
        if (response.status === 429) cooldownUntil = now() + 60_000
        throw Object.assign(new Error('upstream'), { status: response.status })
      }
      const data = await response.json()
      if (data.rtcode !== '0000' || !Array.isArray(data.msgArray)) throw new Error('invalid_response')
      const fetchedAt = now()
      for (const item of data.msgArray) {
        const symbol = String(item.c ?? '')
        if (!needed.includes(symbol)) continue
        try {
          const quote = parseMisQuote(item, fetchedAt)
          cache.set(symbol, reconcileQuote(cache.get(symbol), quote))
        } catch { /* Empty channel placeholders must not overwrite real quotes. */ }
      }
      while (cache.size > 300) cache.delete(cache.keys().next().value)
    })()
    pending.set(requestKey, request)
    try { await request } finally { pending.delete(requestKey) }
  }
  return async function handler(req, res) {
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
    const groups = [symbols.filter(s => s === 't00'), symbols.filter(s => s !== 't00')].filter(g => g.length)
    const force = req.query?.fresh === '1'
    const results = await Promise.allSettled(groups.map(group => readBatch(group, force)))
    const limited = results.some(r => r.status === 'rejected' && r.reason.status === 429)
    const quotes = {}, errors = {}
    groups.forEach((group, i) => {
      for (const symbol of group) {
        const quote = cache.get(symbol)
        if (quote) quotes[symbol] = quote
        if (results[i].status === 'rejected') errors[symbol] = limited ? '行情來源暫時限制查詢，稍後重試' : '證交所行情暫時無法更新，保留上次資料'
        else if (!quote) errors[symbol] = '尚無有效報價，請確認代號或稍後重試'
      }
    })
    if (limited) res.setHeader('Retry-After', '60')
    if (!force && Object.keys(quotes).length === symbols.length && !Object.keys(errors).length) {
      res.setHeader('Vercel-CDN-Cache-Control', 'public, s-maxage=5, stale-while-revalidate=30')
    }
    return res.status(Object.keys(quotes).length ? 200 : limited ? 429 : 502)
      .json({ quotes, errors, retryAfterSeconds: limited ? 60 : 0 })
  }
}

export default createStockHandler()
