import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeRealtimeQuote, parseStockQuote } from '../src/utils/twQuote.js'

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

test('locked limit down skips zero ask placeholder and uses first positive ask', () => {
  const quote = parseStockQuote({
    z: '-',
    a: '0.0000_499.0000_499.5000_',
    b: '-',
    u: '609.0000',
    w: '499.0000',
    y: '554.0000',
  })

  assert.equal(quote.displayPrice, 499)
  assert.equal(quote.priceSource, 'ask')
  assert.equal(quote.isLimitUp, false)
  assert.equal(quote.isLimitDown, true)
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
