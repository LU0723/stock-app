const PRICE_EPSILON = 0.0001

export function isFinitePrice(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

export function parseMisPrice(value) {
  if (value === undefined || value === null) return null

  const text = String(value).replace(/,/g, '').trim()
  if (!text || text === '-') return null

  for (const group of text.split('|')) {
    for (const part of group.split('_')) {
      const candidate = part.trim()
      if (!candidate || candidate === '-') continue

      const price = Number(candidate)
      if (Number.isFinite(price) && price > 0) return price
    }
  }

  return null
}

function approxEqual(a, b) {
  return isFinitePrice(a) && isFinitePrice(b) && Math.abs(a - b) <= PRICE_EPSILON
}

function parseBookSide(value) {
  const levels = String(value ?? '').split(/[|_]/).map(level => level.trim()).filter(level => level && level !== '-')
  // MIS displays a leading zero as a market order, not an empty side.
  const isMarket = levels.length > 0 && Number(levels[0]) === 0
  return { price: isMarket ? null : parseMisPrice(value), isMarket,
    isEmpty: value !== undefined && value !== null && levels.length === 0 }
}

function resolveDisplayPrice({ lastPrice, bestBid, bestAsk, previousClose, lockedUp, lockedDown, allowBook }) {
  // A locked book is a better current reference than an earlier execution.
  if (lockedUp) return { displayPrice: bestBid, priceSource: 'bid' }
  if (lockedDown) return { displayPrice: bestAsk, priceSource: 'ask' }
  if (isFinitePrice(lastPrice)) return { displayPrice: lastPrice, priceSource: 'trade' }
  if (allowBook && isFinitePrice(bestBid) && !isFinitePrice(bestAsk)) return { displayPrice: bestBid, priceSource: 'bid' }
  if (allowBook && isFinitePrice(bestAsk) && !isFinitePrice(bestBid)) return { displayPrice: bestAsk, priceSource: 'ask' }
  if (allowBook && isFinitePrice(bestBid) && isFinitePrice(bestAsk) && bestBid <= bestAsk) {
    return { displayPrice: (bestBid + bestAsk) / 2, priceSource: 'mid' }
  }
  if (isFinitePrice(previousClose)) return { displayPrice: previousClose, priceSource: 'previousClose' }
  return { displayPrice: null, priceSource: null }
}

export function parseStockQuote(item) {
  const lastPrice = parseMisPrice(item?.z)
  const bid = parseBookSide(item?.b), ask = parseBookSide(item?.a)
  const bestBid = bid.price, bestAsk = ask.price
  const bidIsMarket = item?.bidIsMarket ?? bid.isMarket
  const askIsMarket = item?.askIsMarket ?? ask.isMarket
  const bidIsEmpty = item?.bidIsEmpty ?? bid.isEmpty
  const askIsEmpty = item?.askIsEmpty ?? ask.isEmpty
  const isTrial = String(item?.ts) === '1' || item?.isTrial === true
  const previousClose = parseMisPrice(item?.y)
  const limitUp = parseMisPrice(item?.u)
  const limitDown = parseMisPrice(item?.w)
  const allowBook = !isTrial && !bidIsMarket && !askIsMarket
  const lockedUp = allowBook && approxEqual(bestBid, limitUp) && askIsEmpty
  const lockedDown = allowBook && approxEqual(bestAsk, limitDown) && bidIsEmpty
  const { displayPrice, priceSource } = resolveDisplayPrice({
    lastPrice,
    bestBid,
    bestAsk,
    previousClose,
    lockedUp,
    lockedDown,
    allowBook,
  })

  return {
    lastPrice,
    bestBid,
    bestAsk,
    isTrial, bidIsMarket, askIsMarket, bidIsEmpty, askIsEmpty,
    previousClose,
    limitUp,
    limitDown,
    displayPrice,
    priceSource,
    isLimitUp: approxEqual(displayPrice, limitUp) && (priceSource === 'trade' || lockedUp),
    isLimitDown: approxEqual(displayPrice, limitDown) && (priceSource === 'trade' || lockedDown),
  }
}

function validTimestamp(value) {
  return Number.isFinite(value) && value > 0 && value <= 8.64e15 - 8 * 60 * 60 * 1000
}

function sourceTimestamp(quote) {
  const timestamp = quote?.quoteTime
  if (!validTimestamp(timestamp)) return null
  if (validTimestamp(quote.fetchedAt) && timestamp > quote.fetchedAt + 5000) return null
  return timestamp
}

function quoteDay(timestamp) {
  return validTimestamp(timestamp) ? new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 10) : null
}

export function isCurrentTwQuote(quote, now = Date.now()) {
  const priceTime = Object.hasOwn(quote ?? {}, 'priceTime') ? quote.priceTime
    : quote?.priceSource === 'trade' ? quote.tradeTime : quote?.quoteTime
  return quote?.price > 0 && quote.priceSource !== 'previousClose' &&
    sourceTimestamp(quote) !== null && quoteDay(quote.quoteTime) === quoteDay(now) &&
    validTimestamp(priceTime) && priceTime <= now + 5000 && quoteDay(priceTime) === quoteDay(now)
}

export function clearStaleTwQuote(quote, now = Date.now()) {
  if (isCurrentTwQuote(quote, now)) return quote
  return { ...quote, price: 0, yesterdayClose: 0, basePrice: null, lastPrice: null,
    bestBid: null, bestAsk: null, limitUp: null, limitDown: null,
    isLimitUp: false, isLimitDown: false, isTrial: false,
    priceSource: null, priceTime: null, quoteTime: null, tradeTime: null, fetchedAt: null }
}

export function reconcileQuote(previous, incoming) {
  if (!incoming) return previous
  if (!previous || previous.provider !== incoming.provider ||
      (previous.symbol && incoming.symbol && previous.symbol !== incoming.symbol)) return incoming
  const previousTime = sourceTimestamp(previous)
  const incomingTime = sourceTimestamp(incoming)
  // Network completion/fetchedAt order is not source chronology. Also covers
  // the first response after reloading with a quote saved in localStorage.
  if (previousTime !== null && (incomingTime === null || incomingTime < previousTime)) return previous
  if (incoming.provider !== 'twse') return incoming

  const previousPrice = positivePrice(previous.lastPrice) ?? (previous.priceSource === 'trade' ? positivePrice(previous.price) : null)
  const previousTradeTime = validTimestamp(previous.tradeTime) ? previous.tradeTime : null
  const incomingTradeTime = validTimestamp(incoming.tradeTime) ? incoming.tradeTime : null
  if (previousPrice === null || previousTradeTime === null || incomingTime === null ||
      quoteDay(previousTradeTime) !== quoteDay(incomingTime) ||
      (incomingTradeTime !== null && incomingTradeTime >= previousTradeTime)) return incoming

  // The book can advance while trade carries an older/missing execution.
  // Retain the known price AND execution time, but still accept a newer locked
  // limit book. Do not carry yesterday's execution into a new trading day.
  const selected = parseStockQuote({ z: previousPrice, b: incoming.bestBid, a: incoming.bestAsk,
    y: incoming.yesterdayClose, u: incoming.limitUp, w: incoming.limitDown,
    isTrial: incoming.isTrial, bidIsMarket: incoming.bidIsMarket, askIsMarket: incoming.askIsMarket,
    bidIsEmpty: incoming.bidIsEmpty, askIsEmpty: incoming.askIsEmpty })
  return { ...incoming, lastPrice: previousPrice, tradeTime: previousTradeTime,
    price: selected.displayPrice, priceSource: selected.priceSource,
    priceTime: selected.priceSource === 'trade' ? previousTradeTime : incomingTime,
    isLimitUp: selected.isLimitUp, isLimitDown: selected.isLimitDown }
}

export function mergeRealtimeQuote(existing, found) {
  if (!found) return existing
  // Provider quotes include source timestamps; keep them through valuation merges.
  if (['fugle', 'shioaji', 'twse'].includes(found.provider)) {
    const latest = reconcileQuote(existing, found)
    return latest === existing ? existing : { ...existing, ...latest, name: latest.name || existing.name }
  }

  const hasFoundPrice = isFinitePrice(found.price)
  const hasExistingPrice = isFinitePrice(existing.price) && existing.price > 0
  const fallbackPrice = isFinitePrice(found.yesterdayClose) ? found.yesterdayClose : existing.price

  return {
    ...existing,
    name: found.name ?? existing.name,
    price: hasFoundPrice ? found.price : (hasExistingPrice ? existing.price : fallbackPrice),
    yesterdayClose: isFinitePrice(found.yesterdayClose) ? found.yesterdayClose : existing.yesterdayClose,
    basePrice: isFinitePrice(found.basePrice) ? found.basePrice : existing.basePrice,
    lastPrice: isFinitePrice(found.lastPrice) ? found.lastPrice : existing.lastPrice,
    bestBid: isFinitePrice(found.bestBid) ? found.bestBid : existing.bestBid,
    bestAsk: isFinitePrice(found.bestAsk) ? found.bestAsk : existing.bestAsk,
    priceSource: found.priceSource ?? existing.priceSource,
    limitUp: isFinitePrice(found.limitUp) ? found.limitUp : existing.limitUp,
    limitDown: isFinitePrice(found.limitDown) ? found.limitDown : existing.limitDown,
    isLimitUp: typeof found.isLimitUp === 'boolean' && isFinitePrice(found.limitUp)
      ? found.isLimitUp
      : existing.isLimitUp,
    isLimitDown: typeof found.isLimitDown === 'boolean' && isFinitePrice(found.limitDown)
      ? found.isLimitDown
      : existing.isLimitDown,
  }
}

function positivePrice(value) {
  return isFinitePrice(value) && value > 0 ? value : null
}

function misDateTime(date, time) {
  if (!/^\d{8}$/.test(date ?? '') || !/^\d{2}:\d{2}:\d{2}$/.test(time ?? '')) return null
  const value = Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${time}+08:00`)
  return Number.isFinite(value) ? value : null
}

export function parseMisQuote(item, fetchedAt = Date.now()) {
  const sourceAt = Number(item.tlong)
  const directPrice = parseMisPrice(item.z)
  const nestedTime = misDateTime(item.d, item.trade?.t)
  // MIS may omit z on a quote-only update while retaining the last execution
  // under trade. Preserve the actual execution and its original time.
  const nestedPrice = nestedTime !== null && (!Number.isFinite(sourceAt) || sourceAt <= 0 || nestedTime <= sourceAt)
    ? parseMisPrice(item.trade?.z) : null
  const usesNested = directPrice === null && nestedPrice !== null
  const parsed = parseStockQuote(usesNested ? { ...item, z: nestedPrice } : item)
  if (!parsed.displayPrice) throw new Error('無有效報價')
  const tradeTime = parsed.lastPrice !== null
    ? usesNested || (nestedPrice !== null && approxEqual(directPrice, nestedPrice))
      ? nestedTime : misDateTime(item.d, item.t)
    : null
  const quoteTime = Number.isFinite(sourceAt) && sourceAt > 0 ? sourceAt : misDateTime(item.d, item.t)
  return {
    symbol: item.c, name: item.c === 't00' ? '加權指數' : item.n,
    market: ['tse', 'otc'].includes(item.ex) ? item.ex : undefined,
    price: parsed.displayPrice, lastPrice: parsed.lastPrice,
    bestBid: parsed.bestBid, bestAsk: parsed.bestAsk,
    isTrial: parsed.isTrial, bidIsMarket: parsed.bidIsMarket, askIsMarket: parsed.askIsMarket,
    bidIsEmpty: parsed.bidIsEmpty, askIsEmpty: parsed.askIsEmpty,
    yesterdayClose: parsed.previousClose, basePrice: parsed.previousClose,
    limitUp: parsed.limitUp, limitDown: parsed.limitDown,
    isLimitUp: parsed.isLimitUp, isLimitDown: parsed.isLimitDown,
    priceSource: parsed.priceSource, provider: 'twse',
    priceTime: parsed.priceSource === 'trade' ? tradeTime : parsed.priceSource === 'previousClose' ? null : quoteTime,
    quoteTime,
    tradeTime, fetchedAt,
  }
}
