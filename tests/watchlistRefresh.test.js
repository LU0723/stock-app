import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parse } from '@babel/parser'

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
