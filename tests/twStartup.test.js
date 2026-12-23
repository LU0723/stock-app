import assert from 'node:assert/strict'
import test from 'node:test'
import { createTwQuoteClient } from '../src/utils/twMarket.js'
import { loadTwStartupQuotes, twStartupSymbols } from '../src/utils/twStartup.js'

const time = Date.parse('2026-12-23T10:00:00+08:00')
const items = symbols => symbols.map(symbol => ({ symbol }))
const quote = symbol => ({ symbol, provider: 'twse', price: 100, fetchedAt: time,
  quoteTime: time, tradeTime: time, priceSource: 'trade' })
const flush = () => new Promise(resolve => setImmediate(resolve))

test('opening priorities follow holdings and the first two category keys, including renamed ETF lists', () => {
  const holdings = items(['0050', '00631L'])
  const watchlist = {
    watch1: { name: '關注', items: items(['2330', '6535', '2891']) },
    watch2: { name: 'ETF', items: items(['0050', '00981A', '00719B', '00631L']) },
    watch3: { name: 'AI', items: items(['2383', '2330']) },
    watch4: { name: '金融航運', items: items(['2881', '2891']) },
    watch5: { name: 'NPU', items: items(['3711', '2383']) },
  }
  assert.deepEqual(twStartupSymbols(holdings, watchlist), {
    priority: ['0050', '00631L', '2330', '6535', '2891', '00981A', '00719B'],
    remaining: ['2383', '2881', '3711'],
  })
})

for (const priorityFails of [false, true]) {
  test(`remaining categories start after all priority attempts settle, including ${priorityFails ? 'a failed priority batch' : 'slow priority batches'}`, async () => {
    const priority = Array.from({ length: 11 }, (_, i) => String(1000 + i))
    const remaining = Array.from({ length: 31 }, (_, i) => String(2000 + i))
    const gates = [], updates = {}
    let active = 0, maximum = 0, firstStageFinished = false
    const client = createTwQuoteClient({ now: () => time, storage: () => null, fetchImpl: async url => {
      const symbols = new URL(url, 'https://test.local').searchParams.get('symbols').split(',')
      active++; maximum = Math.max(maximum, active)
      const response = await new Promise(resolve => gates.push({ symbols, resolve }))
      active--
      return response
    } })
    const success = gate => ({ ok: true, json: async () => ({
      quotes: Object.fromEntries(gate.symbols.map(symbol => [symbol, quote(symbol)])),
    }) })
    const request = loadTwStartupQuotes({
      holdings: items(priority.slice(0, 2)),
      watchlist: {
        watch1: { items: items(priority.slice(2, 5)) }, watch2: { items: items(priority.slice(5)) },
        watch3: { items: items(remaining.slice(0, 12)) }, watch4: { items: items(remaining.slice(12, 23)) },
        watch5: { items: items(remaining.slice(23)) },
      },
      fetchQuotes: client.fetchQuotes, onUpdate: map => Object.assign(updates, map),
      onPrioritySettled: () => { firstStageFinished = true },
    })
    await flush()
    assert.equal(gates.length, 2)
    assert.ok(gates.every(gate => gate.symbols.every(symbol => priority.includes(symbol))))

    gates[1].resolve(priorityFails
      ? { ok: false, status: 502, json: async () => ({ error: 'priority timeout' }) }
      : success(gates[1]))
    await flush()
    assert.equal(gates.length, 3)
    gates[2].resolve(success(gates[2]))
    await flush()
    assert.equal(firstStageFinished, false, 'one priority batch is deliberately still waiting')
    assert.ok(gates.every(gate => gate.symbols.every(symbol => priority.includes(symbol))),
      'no later category may occupy a slot before the priority phase settles')
    assert.ok(updates[priority[10]], 'completed prices must paint while an earlier batch waits')

    gates[0].resolve(success(gates[0]))
    await flush()
    assert.equal(firstStageFinished, true)
    assert.equal(gates.length, 5, 'the first two later batches must start even after an earlier timeout')
    for (let i = 3; i < gates.length; i++) {
      gates[i].resolve(success(gates[i]))
      await flush()
    }
    const result = await request
    assert.equal(result.errors.length, priorityFails ? 1 : 0)
    assert.ok(remaining.every(symbol => updates[symbol]), 'every later category must be attempted and published')
    assert.equal(maximum, 2)
    assert.ok(gates.every(gate => gate.symbols.length <= 5))
    assert.equal(new Set(gates.flatMap(gate => gate.symbols)).size, 42)
  })
}

test('an error in a later batch does not stop the following queued batches', async () => {
  const remaining = Array.from({ length: 16 }, (_, i) => String(2000 + i))
  const calls = [], updates = {}
  const client = createTwQuoteClient({ now: () => time, storage: () => null, fetchImpl: async url => {
    const symbols = new URL(url, 'https://test.local').searchParams.get('symbols').split(',')
    calls.push(symbols)
    if (symbols.includes('2000')) throw Error('one batch failed')
    return { ok: true, json: async () => ({ quotes: Object.fromEntries(symbols.map(symbol => [symbol, quote(symbol)])) }) }
  } })
  const result = await loadTwStartupQuotes({ holdings: [], watchlist: { watch3: { items: items(remaining) } },
    fetchQuotes: client.fetchQuotes, onUpdate: map => Object.assign(updates, map) })
  assert.equal(result.errors.length, 1)
  assert.equal(calls.length, 4)
  assert.equal(updates['2015'].price, 100)
})

test('empty priority categories release the later phase immediately without requesting an empty list', async () => {
  const calls = []
  let released = false
  await loadTwStartupQuotes({ holdings: [], watchlist: { watch5: { items: items(['3711']) } },
    onPrioritySettled: () => { released = true }, fetchQuotes: async (symbols, force, options) => {
      assert.equal(released, true)
      calls.push({ symbols, force, background: options.background })
    } })
  assert.deepEqual(calls, [{ symbols: ['3711'], force: false, background: true }])
})
