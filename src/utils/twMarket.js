import { reconcileQuote, isCurrentTwQuote } from './twQuote.js'
import { TW_CLIENT_TIMEOUT_MS } from './twRequest.js'

const STOCK_BATCH_SIZE = 5

export function taiwanSession(now = Date.now()) {
  const date = new Date(now + 8 * 60 * 60 * 1000)
  const weekday = date.getUTCDay()
  const minutes = date.getUTCHours() * 60 + date.getUTCMinutes()
  return { date: date.toISOString().slice(0, 10),
    // Trial matching + closing buffer; holidays simply have no new trades.
    active: weekday > 0 && weekday < 6 && minutes >= 8 * 60 + 30 && minutes < 13 * 60 + 40 }
}

export function twRefreshInterval() {
  return 20_000
}

export function quoteTimeText(timestamp) {
  if (!Number.isFinite(timestamp)) return '時間未知'
  return new Date(timestamp).toLocaleString('zh-TW', {
    timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  })
}

export function quoteStatus(quote, now = Date.now()) {
  if (!(quote?.price > 0)) return '尚未取得行情'
  const source = { trade: '成交', bid: '買價估算', ask: '賣價估算', mid: '買賣均價估算', previousClose: '昨收' }
  const priceTime = quote?.priceSource === 'previousClose' ? null
    : Object.hasOwn(quote, 'priceTime') ? quote.priceTime
      : quote?.priceSource === 'trade' ? quote?.tradeTime ?? quote?.quoteTime : quote?.quoteTime
  const outdated = !priceTime || priceTime > now + 5000 || now - priceTime > 200_000
  const label = { twse: '證交所', fugle: '富果', shioaji: '永豐' }[quote?.provider] ?? '舊報價'
  const kind = quote.isLimitUp && quote.priceSource === 'bid' ? '漲停買價'
    : quote.isLimitDown && quote.priceSource === 'ask' ? '跌停賣價' : source[quote.priceSource]
  return `${label} · ${quoteTimeText(priceTime)}${kind ? ` · ${kind}` : ''}${quote.isTrial ? ' · 試撮中' : ''}${taiwanSession(now).active && outdated ? ' · 較早報價' : ''}`
}

export function createTwQuoteClient({ fetchImpl = (...args) => fetch(...args), now = Date.now,
  storage = () => globalThis.localStorage } = {}) {
  const cache = new Map(), pending = new Map()
  const stockQueue = []
  const queuedSymbols = new Map()
  let activeStocks = 0
  let retryAt = 0
  const indexKey = 'taiex-last-quote-v1'
  const marketsKey = 'twse-symbol-markets-v1'
  const marketHints = {}
  let marketsLoaded = false

  function loadMarkets() {
    if (marketsLoaded) return
    marketsLoaded = true
    try {
      const saved = JSON.parse(storage()?.getItem(marketsKey) ?? '{}')
      for (const [symbol, market] of Object.entries(saved ?? {})) {
        if (/^[0-9]{4,6}[A-Z]?$/.test(symbol) && ['tse', 'otc'].includes(market)) marketHints[symbol] = market
      }
    } catch { /* Market discovery still works without storage. */ }
  }

  function cachedIndex() {
    for (const [symbol, quote] of cache) {
      if (!isCurrentTwQuote(quote, now())) cache.delete(symbol)
    }
    if (cache.has('t00')) return cache.get('t00')
    try {
      const quote = JSON.parse(storage()?.getItem(indexKey) ?? 'null')
      if (quote?.symbol === 't00' && Number.isFinite(quote.price) && quote.price > 0 &&
          Number.isFinite(quote.fetchedAt) && quote.fetchedAt <= now() && quote.provider === 'twse' &&
          isCurrentTwQuote(quote, now())) {
        cache.set('t00', quote)
        return quote
      }
    } catch { /* Storage limits must not block live quotes. */ }
    return null
  }

  function scheduleStock(task, background, symbols) {
    return new Promise((resolve, reject) => {
      const job = { task, background, symbols, resolve, reject }
      stockQueue.push(job)
      for (const symbol of symbols) queuedSymbols.set(symbol, job)
      pumpStocks()
    })
  }

  function pumpStocks() {
    while (activeStocks < 2 && stockQueue.length) {
      const foreground = stockQueue.findIndex(job => !job.background)
      const job = stockQueue.splice(foreground < 0 ? 0 : foreground, 1)[0]
      for (const symbol of job.symbols) {
        if (queuedSymbols.get(symbol) === job) queuedSymbols.delete(symbol)
      }
      activeStocks++
      Promise.resolve().then(job.task).then(job.resolve, job.reject).finally(() => {
        activeStocks--
        pumpStocks()
      })
    }
  }

  async function fetchQuotes(input, force = false, { onUpdate, background = false } = {}) {
    const symbols = [...new Set(input)]
    if (!symbols.length) return {}
    loadMarkets()
    if (!background) {
      for (const symbol of symbols) {
        const job = queuedSymbols.get(symbol)
        if (job) job.background = false
      }
      pumpStocks()
    }
    cachedIndex()
    const ttl = taiwanSession(now()).active ? 20_000 : 5 * 60_000
    const needed = symbols.filter(s => {
      const q = cache.get(s)
      return !pending.has(s) && (force || !q || now() - q.fetchedAt >= ttl)
    })
    if (needed.length && now() < retryAt) {
      throw new Error('行情查詢暫停，稍後自動重試；目前顯示上次資料')
    }
    const stocks = needed.filter(symbol => symbol !== 't00')
    const batches = needed.includes('t00') ? [['t00']] : []
    // Use the same small batches for visible lists and preloads so a category
    // switch cannot join a larger background request and wait for all of it.
    for (let i = 0; i < stocks.length; i += STOCK_BATCH_SIZE) {
      batches.push(stocks.slice(i, i + STOCK_BATCH_SIZE))
    }
    for (const batch of batches) {
      const read = async () => {
        // A queued request must also respect a limit discovered by an earlier batch.
        if (now() < retryAt) throw new Error('行情查詢暫停，稍後自動重試；目前顯示上次資料')
        const sorted = [...batch].sort()
        const hints = sorted.filter(symbol => marketHints[symbol]).map(symbol => `${symbol}:${marketHints[symbol]}`)
        const res = await fetchImpl(`/api/stock?symbols=${encodeURIComponent(sorted.join(','))}${hints.length ? `&markets=${encodeURIComponent(hints.join(','))}` : ''}${force ? '&fresh=1' : ''}`, {
          signal: AbortSignal.timeout(TW_CLIENT_TIMEOUT_MS),
        })
        const data = await res.json()
        if (data.retryAfterSeconds || res.status === 429) retryAt = now() + (data.retryAfterSeconds || 60) * 1000
        if (!res.ok) throw new Error(data.error || Object.values(data.errors ?? {})[0] || '行情讀取失敗')
        const accepted = {}
        let marketsChanged = false
        for (const [symbol, quote] of Object.entries(data.quotes ?? {})) {
          if (!batch.includes(symbol) || quote?.symbol !== symbol || !Number.isFinite(quote.price) || quote.price <= 0) continue
          if (!isCurrentTwQuote(quote, now())) {
            data.errors = { ...data.errors, [symbol]: data.errors?.[symbol] || '尚無當日行情，等待證交所更新' }
            continue
          }
          const latest = reconcileQuote(cache.get(symbol), quote)
          accepted[symbol] = latest
          cache.set(symbol, latest)
          if (['tse', 'otc'].includes(quote.market) && marketHints[symbol] !== quote.market) {
            marketHints[symbol] = quote.market
            marketsChanged = true
          }
          if (symbol === 't00') {
            try { storage()?.setItem(indexKey, JSON.stringify(latest)) } catch { /* optional cache */ }
          }
        }
        if (marketsChanged) {
          try { storage()?.setItem(marketsKey, JSON.stringify(marketHints)) } catch { /* optional metadata */ }
        }
        data.quotes = accepted
        return data
      }
      // The index has its own lane; a large watchlist must not delay it.
      const request = batch[0] === 't00' ? read() : scheduleStock(read, background, batch)
      for (const symbol of batch) {
        const task = request.then(data => {
          const quote = data.quotes?.[symbol]
          if (!quote || quote.symbol !== symbol || !Number.isFinite(quote.price) || quote.price <= 0) throw new Error(data.errors?.[symbol] || `${symbol} 無行情資料`)
          if (data.errors?.[symbol]) throw Object.assign(new Error(data.errors[symbol]), { quote })
          return quote
        })
        pending.set(symbol, task)
        // Coalesce only work that is still running. An already-failed batch
        // must not be replayed while unrelated preload batches are pending.
        const release = () => { if (pending.get(symbol) === task) pending.delete(symbol) }
        task.then(release, release)
      }
    }
    const waiting = symbols.map(s => pending.get(s))
    const progress = {}
    const publish = (symbol, quote) => {
      if (!quote) return
      progress[symbol] = quote
      onUpdate?.({ ...progress })
    }
    const results = await Promise.allSettled(waiting.map((task, i) =>
      Promise.resolve(task ?? cache.get(symbols[i])).then(quote => {
        publish(symbols[i], quote)
        return quote
      }, error => {
        publish(symbols[i], error.quote)
        throw error
      })))
    results.forEach((_, i) => { if (pending.get(symbols[i]) === waiting[i]) pending.delete(symbols[i]) })
    const quotes = {}, errors = []
    results.forEach((result, i) => {
      if (result.status === 'fulfilled' && result.value) quotes[symbols[i]] = result.value
      else {
        if (result.reason?.quote) quotes[symbols[i]] = result.reason.quote
        errors.push({ symbol: symbols[i], message: result.reason?.message || '無行情資料' })
      }
    })
    if (errors.length) {
      const messages = [...new Set(errors.map(e => e.message))]
      const message = messages.length === 1 && !Object.keys(quotes).length
        ? messages[0] : messages.map(message =>
          `${errors.filter(error => error.message === message).map(error => error.symbol).join('、')}：${message}`).join('；')
      throw Object.assign(new Error(message), { quotes })
    }
    return quotes
  }
  return { fetchQuotes, cachedIndex }
}

const client = createTwQuoteClient()
export const fetchStockMapCached = client.fetchQuotes
export const fetchStockMap = client.fetchQuotes
export const getCachedTaiwanIndex = client.cachedIndex
