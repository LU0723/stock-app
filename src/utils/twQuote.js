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

function resolveDisplayPrice({ lastPrice, bestBid, bestAsk, previousClose }) {
  if (isFinitePrice(lastPrice)) return { displayPrice: lastPrice, priceSource: 'trade' }
  if (isFinitePrice(bestBid) && !isFinitePrice(bestAsk)) return { displayPrice: bestBid, priceSource: 'bid' }
  if (isFinitePrice(bestAsk) && !isFinitePrice(bestBid)) return { displayPrice: bestAsk, priceSource: 'ask' }
  if (isFinitePrice(bestBid) && isFinitePrice(bestAsk)) {
    return { displayPrice: (bestBid + bestAsk) / 2, priceSource: 'mid' }
  }
  if (isFinitePrice(previousClose)) return { displayPrice: previousClose, priceSource: 'previousClose' }
  return { displayPrice: null, priceSource: null }
}

export function parseStockQuote(item) {
  const lastPrice = parseMisPrice(item?.z)
  const bestBid = parseMisPrice(item?.b)
  const bestAsk = parseMisPrice(item?.a)
  const previousClose = parseMisPrice(item?.y)
  const limitUp = parseMisPrice(item?.u)
  const limitDown = parseMisPrice(item?.w)
  const { displayPrice, priceSource } = resolveDisplayPrice({
    lastPrice,
    bestBid,
    bestAsk,
    previousClose,
  })

  return {
    lastPrice,
    bestBid,
    bestAsk,
    previousClose,
    limitUp,
    limitDown,
    displayPrice,
    priceSource,
    isLimitUp:
      approxEqual(lastPrice, limitUp) ||
      (approxEqual(bestBid, limitUp) && !isFinitePrice(bestAsk)),
    isLimitDown:
      approxEqual(lastPrice, limitDown) ||
      (approxEqual(bestAsk, limitDown) && !isFinitePrice(bestBid)),
  }
}

export function mergeRealtimeQuote(existing, found) {
  if (!found) return existing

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
