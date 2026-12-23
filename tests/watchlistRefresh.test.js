import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parse } from '@babel/parser'
import { createTwQuoteClient, taiwanSession } from '../src/utils/twMarket.js'
import { clearStaleTwQuote, mergeRealtimeQuote } from '../src/utils/twQuote.js'

// Exercise the actual refresh function without installing a DOM/test renderer.
const appSource = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')
const ast = parse(appSource, { sourceType: 'module', plugins: ['jsx'] })
const page = ast.program.body.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'WatchlistPage')
const refresh = page.body.body.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'refreshWatchlist')
const createRefresh = new Function('env', `with (env) { return (${appSource.slice(refresh.start, refresh.end)}); }`)
const refreshKey = page.body.body.flatMap(node => node.type === 'VariableDeclaration' ? node.declarations : [])
  .find(node => node.id.name === 'visibleSymbolsKey').init
const keyFor = new Function('activeTab', 'list', `return (${appSource.slice(refreshKey.start, refreshKey.end)});`)

test('switching categories restarts refresh even when their symbol sets are identical or empty', () => {
  for (const items of [[], [{ symbol: '0050' }]]) {
    assert.notEqual(keyFor('watch1', items), keyFor('watch2', items))
  }
})

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function runCategoryRace(sameCategory = false) {
  const oldRequest = deferred(), newRequest = deferred()
  let holdings = {
    watch1: { name: 'First', items: [{ symbol: '2330' }] },
    watch2: { name: 'Second', items: [{ symbol: '0050' }] },
  }
  const ui = { error: null, loading: false, lastUpdated: '--' }
  let foregroundCalls = 0
  const activeTabRef = { current: 'watch1' }
  const shared = {
    refreshCount: { current: 0 },
    refreshVersion: { current: 0 },
    preloadedSymbols: { current: '' },
    activeTabRef,
    quoteDay: '2026-12-22',
    WATCH_KEYS: ['watch1', 'watch2'],
    setIsFetching: value => { ui.loading = value },
    setFetchError: value => { ui.error = value },
    setLastUpdated: value => { ui.lastUpdated = value },
    setWatchlistMap: updater => { holdings = updater(holdings) },
    saveWatchlist: () => {},
    setTaiex: () => {},
    oldestTwQuote: quotes => [...quotes].sort((a, b) => a.quoteTime - b.quoteTime)[0],
    quoteTimeText: String,
    clearStaleTwQuote: quote => quote,
    mergeRealtimeQuote: (existing, incoming) => ({ ...existing, ...incoming }),
    fetchStockMapCached: async (symbols, force, options) => {
      if (symbols[0] === 't00') return { t00: { symbol: 't00', quoteTime: 200 } }
      if (options?.background) return {}
      if (++foregroundCalls === 1) return oldRequest.promise
      const quotes = await newRequest.promise
      options?.onUpdate?.(quotes)
      return quotes
    },
  }

  const refreshFirst = createRefresh({ ...shared, activeTab: 'watch1' })
  const first = refreshFirst(holdings)
  await new Promise(resolve => setImmediate(resolve))

  activeTabRef.current = sameCategory ? 'watch1' : 'watch2'
  const refreshSecond = createRefresh({ ...shared, activeTab: activeTabRef.current })
  const second = refreshSecond(holdings)
  const symbol = sameCategory ? '2330' : '0050'
  newRequest.resolve({ [symbol]: { symbol, price: 100, quoteTime: 200 } })
  await second
  const afterNewSuccess = { ...ui }

  // The old call can carry a usable earlier quote along with its timeout.
  oldRequest.reject(Object.assign(new Error('2330 old-category timeout'), {
    quotes: { '2330': { symbol: '2330', price: 90, quoteTime: 100 } },
  }))
  await first
  await new Promise(resolve => setImmediate(resolve))
  return { afterNewSuccess, afterOldFailure: { ...ui }, holdings }
}

test('a late failure from the previous category cannot replace the visible category success', async () => {
  const { afterNewSuccess, afterOldFailure } = await runCategoryRace()
  assert.equal(afterNewSuccess.error, null)
  assert.equal(afterOldFailure.error, null)
})

test('the visible category stops loading when its request finishes despite an older request still running', async () => {
  const { afterNewSuccess } = await runCategoryRace()
  assert.equal(afterNewSuccess.loading, false)
})

test('a late old-category quote cannot replace the visible category source-update label', async () => {
  const { afterNewSuccess, afterOldFailure, holdings } = await runCategoryRace()
  assert.equal(afterNewSuccess.lastUpdated, '200')
  assert.equal(afterOldFailure.lastUpdated, '200')
  assert.equal(holdings.watch2.items[0].price, 100)
})

test('an older refresh of the same category cannot overwrite a newer refresh success', async () => {
  const { afterNewSuccess, afterOldFailure } = await runCategoryRace(true)
  assert.deepEqual(afterNewSuccess, { error: null, loading: false, lastUpdated: '200' })
  assert.deepEqual(afterOldFailure, afterNewSuccess)
})

for (const slowFails of [false, true]) {
  test(`watchlist state displays a fast batch before the slow batch ${slowFails ? 'times out' : 'finishes'}`, async () => {
    let time = Date.parse('2026-12-23T10:00:00+08:00')
    const symbols = ['0050', '00981A', '00403A', '00719B', '00685L', '00663L', '00675L', '00631L']
    const makeQuote = (symbol, quoteTime = time) => ({ symbol, provider: 'twse', price: 100,
      fetchedAt: time, quoteTime, tradeTime: quoteTime, priceSource: 'trade' })
    let holdings = {
      watch1: { name: 'ETF', items: symbols.map(symbol => ({
        ...makeQuote(symbol, time - 86400000), shares: 100, avgCost: 80,
      })) },
    }
    const gates = [], saved = []
    const ui = { loading: false, error: null }
    const client = createTwQuoteClient({ now: () => time, storage: () => null, fetchImpl: url => {
      const batch = new URL(url, 'https://test.local').searchParams.get('symbols').split(',')
      if (batch[0] === 't00') return Promise.resolve({ ok: true, json: async () => ({ quotes: { t00: makeQuote('t00') } }) })
      return new Promise(resolve => gates.push({ symbols: batch, resolve }))
    } })
    const refresh = createRefresh({
      activeTab: 'watch1', activeTabRef: { current: 'watch1' }, refreshVersion: { current: 0 },
      quoteDay: taiwanSession(time).date, preloadedSymbols: { current: '' }, WATCH_KEYS: ['watch1'],
      fetchStockMapCached: client.fetchQuotes,
      setIsFetching: value => { ui.loading = value }, setFetchError: value => { ui.error = value },
      setLastUpdated: () => {}, setTaiex: () => {},
      setWatchlistMap: updater => { holdings = updater(holdings) },
      saveWatchlist: map => { saved.push(structuredClone(map)) },
      clearStaleTwQuote: value => clearStaleTwQuote(value, time), mergeRealtimeQuote,
      oldestTwQuote: quotes => [...quotes].sort((a, b) => a.quoteTime - b.quoteTime)[0], quoteTimeText: String,
    })
    const pendingRefresh = refresh(holdings)
    const flush = () => new Promise(resolve => setImmediate(resolve))
    const success = gate => ({ ok: true, json: async () => ({
      quotes: Object.fromEntries(gate.symbols.map(symbol => [symbol, makeQuote(symbol)])),
    }) })
    await flush()
    assert.equal(gates.length, 2)

    time += 4000
    gates[1].resolve(success(gates[1]))
    await flush()
    const fastSymbols = new Set(gates[1].symbols)
    assert.equal(ui.loading, true, 'the slow request is deliberately still pending')
    assert.ok(saved.length > 0, 'fast prices must be applied and persisted before the overall refresh finishes')
    for (const item of holdings.watch1.items) {
      assert.equal(item.price, fastSymbols.has(item.symbol) ? 100 : 0, 'only current-day completed prices are visible')
      assert.equal(item.shares, 100)
      assert.equal(item.avgCost, 80)
    }

    time += 11000
    gates[0].resolve(slowFails
      ? { ok: false, status: 502, json: async () => ({ error: '來源逾時' }) }
      : success(gates[0]))
    await pendingRefresh
    assert.equal(ui.loading, false)
    if (slowFails) assert.match(ui.error, /來源逾時/)
    else assert.equal(ui.error, null)
    for (const item of holdings.watch1.items) {
      assert.equal(item.price, !slowFails || fastSymbols.has(item.symbol) ? 100 : 0)
    }
  })
}
