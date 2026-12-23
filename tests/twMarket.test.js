import assert from 'node:assert/strict'
import test from 'node:test'
import { createTwQuoteClient, taiwanSession, quoteStatus, twRefreshInterval } from '../src/utils/twMarket.js'
import { clearStaleTwQuote, isCurrentTwQuote } from '../src/utils/twQuote.js'

const start = Date.parse('2026-12-02T10:00:00+08:00')
const quote = (symbol, time = start) => ({ symbol, provider: 'twse', price: 100,
  fetchedAt: time, quoteTime: time, tradeTime: time - 120_000, priceSource: 'trade' })
const ok = quotes => ({ ok: true, json: async () => ({ quotes }) })

test('Taipei day filtering preserves holdings but removes stale and unknown prices', () => {
  const nextDay = Date.parse('2026-12-03T00:00:00+08:00')
  const holding = { ...quote('2330'), shares: 1000, avgCost: 80, changes: [{ shares: 1000 }] }
  assert.equal(clearStaleTwQuote(holding, start), holding)
  const blank = clearStaleTwQuote(holding, nextDay)
  assert.equal(blank.price, 0)
  assert.equal(blank.yesterdayClose, 0)
  assert.equal(blank.shares, 1000)
  assert.equal(blank.avgCost, 80)
  assert.deepEqual(blank.changes, holding.changes)
  assert.equal(clearStaleTwQuote({ price: 100 }, start).price, 0)
  assert.equal(isCurrentTwQuote({ ...quote('2330'), priceSource: 'previousClose', priceTime: null }, start), false)
  assert.equal(isCurrentTwQuote({ ...quote('2330'), tradeTime: start - 86400000 }, start), false)
})

test('reopened and in-memory index cannot display or reuse yesterday even with a new fetchedAt', async () => {
  let time = start, calls = 0
  const saved = JSON.stringify({ ...quote('t00'), fetchedAt: start + 86400000 })
  const client = createTwQuoteClient({ now: () => time, storage: () => ({ getItem: () => saved }),
    fetchImpl: async () => { calls++; return ok({ t00: quote('t00', time) }) } })
  await client.fetchQuotes(['t00'])
  time = start + 86400000
  assert.equal(client.cachedIndex(), null)
  await client.fetchQuotes(['t00'])
  assert.equal(calls, 2)
  assert.equal(client.cachedIndex().quoteTime, time)
})

test('freshly downloaded old-day and previous-close prices stay blank', async () => {
  for (const stale of [quote('2330', start - 86400000), { ...quote('2330'), priceSource: 'previousClose' }]) {
    const client = createTwQuoteClient({ now: () => start, storage: () => null,
      fetchImpl: async () => ok({ '2330': { ...stale, fetchedAt: start } }) })
    await assert.rejects(client.fetchQuotes(['2330']), error => {
      assert.match(error.message, /尚無當日行情/)
      assert.deepEqual(error.quotes, {})
      return true
    })
  }
})

test('Taipei session boundaries ignore host timezone and weekends', () => {
  for (const [time, active] of [['2026-12-02T08:29:59+08:00', false], ['2026-12-02T08:30:00+08:00', true],
    ['2026-12-02T13:39:59+08:00', true], ['2026-12-02T13:40:00+08:00', false], ['2026-12-05T10:00:00+08:00', false]]) {
    assert.equal(taiwanSession(Date.parse(time)).active, active)
  }
  assert.equal(twRefreshInterval(10), 20_000)
  assert.equal(twRefreshInterval(25), 20_000)
  assert.equal(twRefreshInterval(26), 20_000)
})

test('price freshness uses execution time for trades and book time for estimates', () => {
  assert.doesNotMatch(quoteStatus(quote('2330'), start), /較早報價/)
  assert.doesNotMatch(quoteStatus({ ...quote('2330'), tradeTime: start - 199000 }, start), /較早報價/)
  assert.match(quoteStatus({ ...quote('2330'), tradeTime: start - 201000 }, start), /較早報價/)
  assert.match(quoteStatus({ price: 100 }, start), /舊報價.*時間未知/)
  assert.match(quoteStatus({ ...quote('2330'), priceSource: 'mid' }, start), /均價估算/)
  assert.doesNotMatch(quoteStatus({ ...quote('2330'), priceSource: 'mid', priceTime: start }, start), /較早報價/)
  assert.match(quoteStatus({ ...quote('2330'), priceTime: null }, start), /時間未知.*較早報價/)
  assert.match(quoteStatus({ ...quote('2330'), priceSource: 'bid', isLimitUp: true }, start), /漲停買價/)
  assert.match(quoteStatus({ ...quote('2330'), priceSource: 'ask', isLimitDown: true }, start), /跌停賣價/)
  assert.match(quoteStatus({ ...quote('2330'), isTrial: true }, start), /試撮中/)
})

test('startup index coalesces and persists, expires in session, and forced refresh bypasses client cache', async () => {
  let calls = 0, time = start, saved
  const store = { getItem: () => saved, setItem: (_, value) => { saved = value } }
  const client = createTwQuoteClient({ now: () => time, storage: () => store,
    fetchImpl: async () => { calls++; return ok({ t00: quote('t00', time) }) } })
  await Promise.all([client.fetchQuotes(['t00']), client.fetchQuotes(['t00'])])
  assert.equal(calls, 1)
  assert.equal(client.cachedIndex().price, 100)
  assert.equal(JSON.parse(saved).symbol, 't00')
  await client.fetchQuotes(['t00'])
  assert.equal(calls, 1)
  time += 20_001
  await client.fetchQuotes(['t00'])
  assert.equal(calls, 2)
  await client.fetchQuotes(['t00'], true)
  assert.equal(calls, 3)
  const reopened = createTwQuoteClient({ now: () => time, storage: () => store })
  assert.equal(reopened.cachedIndex().fetchedAt, time)
})

test('corrupt persistent index cannot poison cache indefinitely', () => {
  const client = createTwQuoteClient({ now: () => start, storage: () => ({ getItem: () => JSON.stringify({ symbol: 't00', price: 100, provider: 'fugle' }) }) })
  assert.equal(client.cachedIndex(), null)
})

test('verified ETF markets survive reload and are sent as hints without persisting prices', async () => {
  const values = new Map(), urls = []
  const storage = () => ({ getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) })
  const fetchImpl = async url => {
    urls.push(url)
    return ok({ '0050': { ...quote('0050'), market: 'tse' }, '00719B': { ...quote('00719B'), market: 'otc' } })
  }
  await createTwQuoteClient({ now: () => start, storage, fetchImpl }).fetchQuotes(['0050', '00719B'])
  const saved = JSON.parse(values.get('twse-symbol-markets-v1'))
  assert.deepEqual(saved, { '0050': 'tse', '00719B': 'otc' })
  await createTwQuoteClient({ now: () => start, storage, fetchImpl }).fetchQuotes(['0050', '00719B'])
  assert.equal(new URL(urls[1], 'https://test.local').searchParams.get('markets'), '0050:tse,00719B:otc')
})

test('one failed ETF batch reports its shared timeout once while preserving same-day prices', async () => {
  const symbols = ['0050', '00719B', '00631L']
  const client = createTwQuoteClient({ now: () => start, storage: () => null, fetchImpl: async () => ({
    ok: true, json: async () => ({
      quotes: Object.fromEntries(symbols.map(symbol => [symbol, quote(symbol)])),
      errors: Object.fromEntries(symbols.map(symbol => [symbol, '行情逾時'])),
    }),
  }) })
  await assert.rejects(client.fetchQuotes(symbols), error => {
    assert.equal(error.message.match(/行情逾時/g).length, 1)
    assert.ok(symbols.every(symbol => error.message.includes(symbol)))
    assert.equal(Object.keys(error.quotes).length, 3)
    return true
  })
})

test('partial errors retain successful quotes and stop requests during 429 backoff', async () => {
  let calls = 0, time = start
  const client = createTwQuoteClient({ now: () => time, storage: () => null,
    fetchImpl: async () => {
      calls++
      return { ok: true, json: async () => ({ quotes: { '2330': quote('2330', time) },
        errors: { '0050': '額度暫滿' }, retryAfterSeconds: 60 }) }
    } })
  await assert.rejects(client.fetchQuotes(['2330', '0050']), err => {
    assert.equal(err.quotes['2330'].price, 100)
    assert.match(err.message, /0050/)
    return true
  })
  await assert.rejects(client.fetchQuotes(['0050']), /行情查詢暫停/)
  assert.equal(calls, 1)
  time += 60_001
  await client.fetchQuotes(['2330'])
  assert.equal(calls, 2)
})

test('failed network request is released so later retries can recover', async () => {
  let calls = 0
  const client = createTwQuoteClient({ now: () => start, storage: () => null, fetchImpl: async () => {
    if (++calls === 1) throw Error('offline')
    return ok({ '2330': quote('2330') })
  } })
  await assert.rejects(client.fetchQuotes(['2330']), /offline/)
  assert.equal((await client.fetchQuotes(['2330']))['2330'].price, 100)
})

test('a failed preload batch releases its symbols before unrelated background batches finish', async () => {
  const gates = []
  const client = createTwQuoteClient({ now: () => start, storage: () => null, fetchImpl: async url => {
    const symbols = new URL(url, 'https://test.local').searchParams.get('symbols').split(',')
    return new Promise(resolve => gates.push({ symbols, resolve }))
  } })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const success = gate => ok(Object.fromEntries(gate.symbols.map(symbol => [symbol, quote(symbol)])))
  const background = client.fetchQuotes(Array.from({ length: 40 }, (_, i) => String(1000 + i)), false,
    { background: true }).catch(error => error)
  await flush()
  gates[0].resolve({ ok: false, status: 502, json: async () => ({
    errors: Object.fromEntries(gates[0].symbols.map(symbol => [symbol, '舊請求逾時'])),
  }) })
  await flush()
  let outcome = null
  const foreground = client.fetchQuotes(['1000']).then(
    quotes => { outcome = { quotes } }, error => { outcome = { error: error.message } })
  await flush()
  const repeatedOldFailure = outcome?.error === '舊請求逾時'
  gates[1].resolve(success(gates[1]))
  await flush()
  const retry = gates.slice(3).find(gate => gate.symbols.includes('1000'))
  for (let i = 2; i < gates.length; i++) {
    gates[i].resolve(success(gates[i]))
    await flush()
  }
  await Promise.all([background, foreground])
  assert.equal(repeatedOldFailure, false, 'foreground reused an already-rejected request instead of retrying')
  assert.ok(retry, 'a new foreground query must be sent before the background finishes')
  assert.equal(outcome.quotes['1000'].price, 100)
})

test('switching to a prefetched category reuses quotes while the next refresh still updates them', async () => {
  let time = start
  const batches = []
  const client = createTwQuoteClient({ now: () => time, storage: () => null, fetchImpl: async url => {
    const symbols = new URL(url, 'https://test.local').searchParams.get('symbols').split(',')
    batches.push(symbols)
    return ok(Object.fromEntries(symbols.map(symbol => [symbol, quote(symbol, time)])))
  } })
  await client.fetchQuotes(['2330'])
  await client.fetchQuotes(['0050', '2891'])
  time += 8000
  assert.equal((await client.fetchQuotes(['0050']))['0050'].price, 100)
  assert.equal(batches.length, 2)
  time += 12001
  assert.equal((await client.fetchQuotes(['0050']))['0050'].quoteTime, time)
  assert.equal(batches.length, 3)
})

test('large lists paint completed batches before the slowest batch, with bounded stock concurrency and an independent index', async () => {
  const gates = [], updates = {}
  let active = 0, maximum = 0, done = false
  const client = createTwQuoteClient({ now: () => start, storage: () => null, fetchImpl: async url => {
    const symbols = new URL(url, 'https://test.local').searchParams.get('symbols').split(',')
    if (symbols[0] === 't00') return ok({ t00: quote('t00') })
    active++; maximum = Math.max(maximum, active)
    await new Promise(resolve => gates.push({ symbols, resolve }))
    active--
    return ok(Object.fromEntries(symbols.map(symbol => [symbol, quote(symbol)])))
  } })
  const symbols = Array.from({ length: 31 }, (_, i) => String(1000 + i))
  const request = client.fetchQuotes(symbols, false, { onUpdate: map => Object.assign(updates, map) })
    .then(result => { done = true; return result })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  await flush()
  assert.equal(gates.length, 2)
  assert.equal((await client.fetchQuotes(['t00'])).t00.price, 100)
  gates[0].resolve()
  await flush()
  assert.equal(Object.keys(updates).length, 5)
  assert.equal(done, false)
  assert.equal(gates.length, 3)
  for (let i = 1; i < gates.length; i++) {
    gates[i].resolve()
    await flush()
  }
  assert.equal(Object.keys(await request).length, 31)
  assert.equal(maximum, 2)
  assert.ok(gates.every(gate => gate.symbols.length <= 5))
  assert.equal(gates.length, 7)
})

test('an eight-stock category publishes the fast small batch while the first batch is still waiting', async () => {
  const symbols = ['0050', '00981A', '00403A', '00719B', '00685L', '00663L', '00675L', '00631L']
  const gates = [], updates = {}
  let time = start, done = false
  const client = createTwQuoteClient({ now: () => time, storage: () => null, fetchImpl: url => {
    const batch = new URL(url, 'https://test.local').searchParams.get('symbols').split(',')
    return new Promise(resolve => gates.push({ symbols: batch, resolve }))
  } })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const request = client.fetchQuotes(symbols, false, { onUpdate: map => Object.assign(updates, map) })
    .then(quotes => { done = true; return quotes })
  await flush()
  assert.equal(gates.length, 2, 'eight stocks must not share a single slow response')
  assert.ok(gates.every(gate => gate.symbols.length <= 5))

  time = start + 4000
  gates[1].resolve(ok(Object.fromEntries(gates[1].symbols.map(symbol => [symbol, quote(symbol, time)]))))
  await flush()
  assert.deepEqual(Object.keys(updates).sort(), [...gates[1].symbols].sort())
  assert.equal(done, false)
  assert.ok(gates[0].symbols.every(symbol => !updates[symbol]))

  time = start + 12000
  gates[0].resolve(ok(Object.fromEntries(gates[0].symbols.map(symbol => [symbol, quote(symbol, time)]))))
  assert.equal(Object.keys(await request).length, 8)
})

test('a slow small batch timing out cannot discard prices already published by the other batch', async () => {
  const symbols = Array.from({ length: 8 }, (_, i) => String(1000 + i))
  const gates = [], updates = {}
  const client = createTwQuoteClient({ now: () => start, storage: () => null, fetchImpl: url => {
    const batch = new URL(url, 'https://test.local').searchParams.get('symbols').split(',')
    return new Promise(resolve => gates.push({ symbols: batch, resolve }))
  } })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const request = client.fetchQuotes(symbols, false, { onUpdate: map => Object.assign(updates, map) })
  const failed = assert.rejects(request, error => {
    assert.match(error.message, /來源逾時/)
    assert.deepEqual(Object.keys(error.quotes).sort(), [...gates[1].symbols].sort())
    return true
  })
  await flush()
  assert.equal(gates.length, 2)
  gates[1].resolve(ok(Object.fromEntries(gates[1].symbols.map(symbol => [symbol, quote(symbol)]))))
  await flush()
  assert.equal(Object.keys(updates).length, 3)
  gates[0].resolve({ ok: false, status: 502, json: async () => ({ error: '來源逾時' }) })
  await failed
  assert.equal(Object.keys(updates).length, 3)
})

test('new foreground work takes the next available slot ahead of queued background preloads', async () => {
  const gates = []
  const client = createTwQuoteClient({ now: () => start, storage: () => null, fetchImpl: async url => {
    const symbols = new URL(url, 'https://test.local').searchParams.get('symbols').split(',')
    await new Promise(resolve => gates.push({ symbols, resolve }))
    return ok(Object.fromEntries(symbols.map(symbol => [symbol, quote(symbol)])))
  } })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const background = client.fetchQuotes(Array.from({ length: 30 }, (_, i) => String(1000 + i)), false, { background: true })
  await flush()
  const foreground = client.fetchQuotes(['2330'])
  gates[0].resolve()
  await flush()
  assert.deepEqual(gates[2].symbols, ['2330'])
  for (let i = 1; i < gates.length; i++) {
    gates[i].resolve()
    await flush()
  }
  assert.equal((await foreground)['2330'].price, 100)
  assert.equal(Object.keys(await background).length, 30)
})

test('switching to a category already queued for preload promotes its existing batch without duplicate requests', async () => {
  const gates = []
  const client = createTwQuoteClient({ now: () => start, storage: () => null, fetchImpl: async url => {
    const symbols = new URL(url, 'https://test.local').searchParams.get('symbols').split(',')
    await new Promise(resolve => gates.push({ symbols, resolve }))
    return ok(Object.fromEntries(symbols.map(symbol => [symbol, quote(symbol)])))
  } })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const background = client.fetchQuotes(Array.from({ length: 40 }, (_, i) => String(1000 + i)), false, { background: true })
  await flush()
  const foreground = client.fetchQuotes(['1035'])
  gates[0].resolve()
  await flush()
  assert.ok(gates[2].symbols.includes('1035'))
  for (let i = 1; i < gates.length; i++) {
    gates[i].resolve()
    await flush()
  }
  assert.equal((await foreground)['1035'].price, 100)
  assert.equal(Object.keys(await background).length, 40)
  assert.equal(gates.length, 8)
})

test('a slow stock request cannot delay the independent index request', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const client = createTwQuoteClient({ now: () => start, storage: () => null, fetchImpl: async url => {
    if (!decodeURIComponent(url).includes('t00')) await gate
    return ok(decodeURIComponent(url).includes('t00') ? { t00: quote('t00') } : { '2330': quote('2330') })
  } })
  let stocksDone = false
  const stockRequest = client.fetchQuotes(['2330']).then(result => { stocksDone = true; return result })
  assert.equal((await client.fetchQuotes(['t00'])).t00.price, 100)
  assert.equal(stocksDone, false)
  release()
  await stockRequest
})

test('upstream refresh failure remains visible while preserving the last known quote', async () => {
  const old = quote('2330', start - 120000)
  const client = createTwQuoteClient({ now: () => start, storage: () => null, fetchImpl: async () => ({
    ok: true, json: async () => ({ quotes: { '2330': old }, errors: { '2330': '來源更新失敗' } }),
  }) })
  await assert.rejects(client.fetchQuotes(['2330']), error => {
    assert.equal(error.quotes['2330'].quoteTime, start - 120000)
    assert.match(error.message, /來源更新失敗/)
    return true
  })
})

test('stable sorted URLs enable edge reuse and only manual refresh asks to bypass caches', async () => {
  const urls = [], options = []
  const client = createTwQuoteClient({ now: () => start, storage: () => null, fetchImpl: async (url, opt) => {
    urls.push(url); options.push(opt)
    return ok({ '2330': quote('2330'), '0050': quote('0050') })
  } })
  await client.fetchQuotes(['2330', '0050'])
  await client.fetchQuotes(['2330', '0050'], true)
  assert.equal(new URL(urls[0], 'https://test.local').searchParams.get('symbols'), '0050,2330')
  assert.ok(!urls[0].includes('fresh='))
  assert.ok(urls[1].endsWith('&fresh=1'))
  assert.equal(options[0].cache, undefined)
})

test('a late edge response cannot overwrite a newer manual refresh', async () => {
  let calls = 0, time = start
  const client = createTwQuoteClient({ now: () => time, storage: () => null, fetchImpl: async () => {
    calls++
    return ok({ '2330': calls === 1 ? quote('2330', start) : { ...quote('2330', start - 1000), price: 90 } })
  } })
  await client.fetchQuotes(['2330'], true)
  time += 20001
  assert.equal((await client.fetchQuotes(['2330']))['2330'].price, 100)
})

test('client cache keeps the latest known trade when source updates include an older trade', async () => {
  let calls = 0, time = start
  const client = createTwQuoteClient({ now: () => time, storage: () => null, fetchImpl: async () => {
    calls++
    return ok({ '2330': calls === 1 ? quote('2330')
      : { ...quote('2330', time), price: 90, lastPrice: 90, tradeTime: start - 180000 } })
  } })
  await client.fetchQuotes(['2330'])
  time += 20001
  const q = (await client.fetchQuotes(['2330']))['2330']
  assert.equal(q.quoteTime, time)
  assert.equal(q.tradeTime, start - 120000)
  assert.equal(q.price, 100)
  assert.equal(q.lastPrice, 100)
})
