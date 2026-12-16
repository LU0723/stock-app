import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeRealtimeQuote, parseStockQuote, reconcileQuote } from '../src/utils/twQuote.js'

test('locked limit up with bid only uses bid and flags limit up', () => {
  const quote = parseStockQuote({
    z: '-',
    b: '110.00|109.50',
    a: '-',
    u: '110.00',
    w: '90.00',
  })

  assert.equal(quote.displayPrice, 110)
  assert.equal(quote.priceSource, 'bid')
  assert.equal(quote.isLimitUp, true)
  assert.equal(quote.isLimitDown, false)
})

test('locked limit down with ask only uses ask and flags limit down', () => {
  const quote = parseStockQuote({
    z: '-',
    a: '90.00|90.50',
    b: '-',
    u: '110.00',
    w: '90.00',
  })

  assert.equal(quote.displayPrice, 90)
  assert.equal(quote.priceSource, 'ask')
  assert.equal(quote.isLimitUp, false)
  assert.equal(quote.isLimitDown, true)
})

test('a leading zero is a market order and cannot be valued as the next priced ask', () => {
  const quote = parseStockQuote({
    z: '-',
    a: '0.0000_499.0000_499.5000_',
    b: '-',
    u: '609.0000',
    w: '499.0000',
    y: '554.0000',
  })

  assert.equal(quote.displayPrice, 554)
  assert.equal(quote.priceSource, 'previousClose')
  assert.equal(quote.askIsMarket, true)
  assert.equal(quote.isLimitUp, false)
  assert.equal(quote.isLimitDown, false)
})

test('trade price uses last price and does not flag normal trade as limit', () => {
  const quote = parseStockQuote({
    z: '105.00',
    u: '110.00',
    w: '90.00',
  })

  assert.equal(quote.displayPrice, 105)
  assert.equal(quote.priceSource, 'trade')
  assert.equal(quote.isLimitUp, false)
  assert.equal(quote.isLimitDown, false)
})

test('merge keeps old limit prices when current quote lacks valid limits', () => {
  const existing = {
    symbol: '2330',
    price: 100,
    yesterdayClose: 100,
    limitUp: 110,
    limitDown: 90,
    isLimitUp: true,
    isLimitDown: false,
  }
  const found = {
    price: 101,
    yesterdayClose: 100,
    limitUp: null,
    limitDown: null,
    isLimitUp: false,
    isLimitDown: false,
  }

  const merged = mergeRealtimeQuote(existing, found)

  assert.equal(merged.price, 101)
  assert.equal(merged.limitUp, 110)
  assert.equal(merged.limitDown, 90)
  assert.equal(merged.isLimitUp, true)
  assert.equal(merged.isLimitDown, false)
})

test('refresh-style merge preserves limit data and flags across updates', () => {
  const existing = {
    symbol: '2330',
    price: 100,
    yesterdayClose: 100,
    limitUp: 110,
    limitDown: 90,
    isLimitUp: false,
    isLimitDown: false,
  }
  const found = {
    price: 110,
    yesterdayClose: 100,
    limitUp: 110,
    limitDown: 90,
    isLimitUp: true,
    isLimitDown: false,
  }

  const merged = mergeRealtimeQuote(existing, found)

  assert.equal(merged.limitUp, 110)
  assert.equal(merged.limitDown, 90)
  assert.equal(merged.isLimitUp, true)
  assert.equal(merged.isLimitDown, false)
})

test('unlocking a limit clears its badge while preserving holdings and history', () => {
  const changes = [{ date: '2026-12-09', shares: 100 }]
  const old = { symbol: '2330', shares: 100, changes, price: 110, isLimitUp: true }
  const updated = mergeRealtimeQuote(old, { provider: 'twse', price: 109, priceSource: 'trade', isLimitUp: false, isLimitDown: false })
  assert.equal(updated.price, 109)
  assert.equal(updated.isLimitUp, false)
  assert.equal(updated.shares, 100)
  assert.equal(updated.changes, changes)
})

const execution = {
  symbol: '2330', provider: 'twse', priceSource: 'trade', price: 2120, lastPrice: 2120,
  quoteTime: Date.parse('2026-12-09T09:54:05+08:00'),
  tradeTime: Date.parse('2026-12-09T09:54:05+08:00'),
  priceTime: Date.parse('2026-12-09T09:54:05+08:00'),
  bestBid: 2115, bestAsk: 2120, limitUp: 2340, limitDown: 1920,
}

test('a reloaded saved holding cannot be overwritten by the older snapshot from the screenshot', () => {
  const saved = JSON.parse(JSON.stringify({ ...execution, shares: 1000, avgCost: 1800, changes: [{ shares: 1000 }] }))
  const older = { ...execution, price: 2115, lastPrice: 2115,
    quoteTime: Date.parse('2026-12-09T09:54:00+08:00'),
    tradeTime: Date.parse('2026-12-09T09:52:50+08:00') }
  const merged = mergeRealtimeQuote(saved, older)
  assert.equal(merged, saved)
  assert.equal(merged.price, 2120)
  assert.equal(merged.tradeTime, execution.tradeTime)
  assert.equal(merged.shares, 1000)
})

test('newer book time cannot move the known execution price and time backwards', () => {
  const newerBook = { ...execution, quoteTime: execution.quoteTime + 10000,
    price: 2115, lastPrice: 2115, tradeTime: execution.tradeTime - 75000 }
  const q = reconcileQuote(execution, newerBook)
  assert.equal(q.quoteTime, newerBook.quoteTime)
  assert.equal(q.tradeTime, execution.tradeTime)
  assert.equal(q.lastPrice, 2120)
  assert.equal(q.price, 2120)
  assert.equal(q.priceTime, execution.tradeTime)
})

test('preserving a known execution still permits a new locked limit book', () => {
  const incoming = { ...execution, quoteTime: execution.quoteTime + 10000, price: 2340,
    bestBid: 2340, bestAsk: null, priceSource: 'bid', isLimitUp: true,
    bidIsEmpty: false, askIsEmpty: true, bidIsMarket: false, askIsMarket: false, isTrial: false,
    lastPrice: 2115, tradeTime: execution.tradeTime - 75000 }
  const q = reconcileQuote(execution, incoming)
  assert.equal(q.price, 2340)
  assert.equal(q.isLimitUp, true)
  assert.equal(q.priceSource, 'bid')
  assert.equal(q.priceTime, incoming.quoteTime)
  assert.equal(q.lastPrice, 2120)
  assert.equal(q.tradeTime, execution.tradeTime)
})

test('the next trading day does not inherit the previous day execution', () => {
  const incoming = { ...execution, quoteTime: Date.parse('2026-12-10T08:40:00+08:00'),
    tradeTime: null, lastPrice: null, priceSource: 'previousClose' }
  assert.equal(reconcileQuote(execution, incoming), incoming)
})

test('a genuinely newer execution updates its price and time together', () => {
  const incoming = { ...execution, quoteTime: execution.quoteTime + 10000,
    tradeTime: execution.tradeTime + 5000, price: 2125, lastPrice: 2125 }
  assert.equal(reconcileQuote(execution, incoming), incoming)
})

test('market orders and unknown book sides do not imply an empty side at a limit', () => {
  for (const b of ['0', '0.0000_', '0_54.9_', undefined, 'unknown']) {
    const q = parseStockQuote({ z: '55.5', b, a: '49.8_', y: '55.3', u: '60.8', w: '49.8', ts: '0' })
    assert.equal(q.displayPrice, 55.5)
    assert.equal(q.isLimitDown, false)
  }
  const up = parseStockQuote({ z: '55.5', b: '60.8_', a: '0_', y: '55.3', u: '60.8', w: '49.8', ts: '0' })
  assert.equal(up.displayPrice, 55.5)
  assert.equal(up.isLimitUp, false)
})
