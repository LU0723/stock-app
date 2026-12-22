import assert from 'node:assert/strict'
import test from 'node:test'
import { createStockHandler } from '../api/stock.js'
import { parseMisQuote } from '../src/utils/twQuote.js'
import { TWSE_REQUEST_TIMEOUT_MS, TW_CLIENT_TIMEOUT_MS } from '../src/utils/twRequest.js'
import { setTimeout as delay } from 'node:timers/promises'
import { readFileSync } from 'node:fs'

function response() {
  return { code: 200, headers: {}, setHeader(k, v) { this.headers[k] = v },
    status(code) { this.code = code; return this }, json(body) { this.body = body; return this } }
}
const request = symbols => ({ method: 'GET', query: { symbols } })
const start = Date.parse('2026-12-07T10:00:00+08:00')
const item = (c, time = start) => ({ c, n: '測試', z: '105', y: '100', d: '20261207', t: '09:59:58', tlong: String(time) })
const ok = items => ({ ok: true, json: async () => ({ rtcode: '0000', msgArray: items }) })

test('a valid opening-session response after the old five-second deadline is accepted', async () => {
  let sourceSignal
  const handler = createStockHandler({ now: () => start, fetchImpl: async (_, options) => {
    sourceSignal = options.signal
    await delay(5200, undefined, { signal: sourceSignal })
    return ok([item('2330'), item('2891'), item('6535')])
  } })
  const res = response()
  await handler(request('2330,2891,6535'), res)
  assert.equal(sourceSignal.aborted, false)
  assert.equal(res.code, 200)
  assert.deepEqual(Object.keys(res.body.quotes).sort(), ['2330', '2891', '6535'])
  assert.deepEqual(res.body.errors, {})
})

test('timeout budgets leave room for upstream work and deployment overhead', () => {
  const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url)))
  assert.ok(TWSE_REQUEST_TIMEOUT_MS > 10_000)
  assert.ok(TW_CLIENT_TIMEOUT_MS >= TWSE_REQUEST_TIMEOUT_MS + 5000)
  assert.ok(config.functions['api/stock.js'].maxDuration * 1000 > TW_CLIENT_TIMEOUT_MS)
})

test('trace mode reports source phases without changing requests, timeout signals or cache reuse', async () => {
  let calls = 0
  const handler = createStockHandler({ now: () => start, fetchImpl: async (_, options) => {
    calls++
    assert.equal(options.cache, 'no-store')
    assert.equal(options.redirect, 'error')
    assert.equal(options.signal.aborted, false)
    return ok([item('2330')])
  } })
  const first = response()
  await handler({ method: 'GET', query: { symbols: '2330', trace: '1' } }, first)
  assert.equal(first.body.telemetry.groups[0].samples[0].stage, 'complete')
  assert.equal(first.headers['Vercel-CDN-Cache-Control'], 'no-store')
  const cached = response()
  await handler({ method: 'GET', query: { symbols: '2330', trace: '1' } }, cached)
  assert.equal(calls, 1)
  assert.equal(cached.body.telemetry.groups[0].cacheHit, true)
  assert.deepEqual(cached.body.telemetry.groups[0].samples, [])
})

test('historical transport replay is opt-in diagnostic mode and never changes ordinary requests', async () => {
  const calls = []
  const handler = createStockHandler({ now: () => start, fetchImpl: async (_, options) => {
    calls.push(options)
    return ok([item('2330')])
  } })
  await handler({ method: 'GET', query: { symbols: '2330', fresh: '1', profile: 'legacy' } }, response())
  await handler({ method: 'GET', query: { symbols: '2330', fresh: '1', trace: '1', profile: 'legacy' } }, response())
  assert.equal(calls[0].cache, 'no-store')
  assert.equal(calls[0].headers.Accept, 'application/json')
  assert.equal(calls[1].cache, undefined)
  assert.equal(calls[1].headers.Referer, 'https://mis.twse.com.tw')
  assert.equal(calls[1].signal.aborted, false)
})

test('diagnostic malformed-response capture distinguishes a complete HTML body from slow body delivery', async () => {
  const handler = createStockHandler({ now: () => start, fetchImpl: async () =>
    new Response('<html>temporary error</html>', { headers: { 'Content-Type': 'text/html' } }) })
  const res = response()
  await handler({ method: 'GET', query: { symbols: '2330', fresh: '1', trace: '1' } }, res)
  assert.equal(res.body.telemetry.groups[0].samples[0].stage, 'body_received')
  assert.equal(res.body.telemetry.groups[0].invalidResponse.contentType, 'text/html')
  assert.equal(res.body.telemetry.groups[0].invalidResponse.preview, '<html>temporary error</html>')
})

test('diagnostics distinguish refusal, throttling, timeout, server and format errors', async () => {
  const cases = [
    [async () => ({ ok: false, status: 403 }), 'access_denied', 403],
    [async () => ({ ok: false, status: 429 }), 'rate_limited', 429],
    [async () => { throw Object.assign(Error('timeout'), { name: 'TimeoutError' }) }, 'timeout', null],
    [async () => ({ ok: false, status: 503 }), 'upstream_http', 503],
    [async () => ({ ok: true, json: async () => { throw new SyntaxError('html') } }), 'invalid_json', null],
    [async () => ({ ok: true, json: async () => ({ rtcode: '9999' }) }), 'invalid_response', null],
  ]
  for (const [fetchImpl, code, status] of cases) {
    const handler = createStockHandler({ now: () => start, fetchImpl })
    const res = response()
    await handler(request('2330'), res)
    assert.equal(res.body.diagnostics['2330'].code, code)
    assert.equal(res.body.diagnostics['2330'].status, status)
    assert.deepEqual(res.body.quotes, {})
    assert.equal(res.headers['Vercel-CDN-Cache-Control'], 'no-store')
  }
})

test('403 cooldown preserves its diagnosis and avoids repeated upstream requests', async () => {
  let calls = 0, time = start
  const handler = createStockHandler({ now: () => time, fetchImpl: async () => { calls++; return { ok: false, status: 403 } } })
  await handler(request('2330'), response())
  time += 30000
  const retry = response()
  await handler(request('0050'), retry)
  assert.equal(calls, 1)
  assert.equal(retry.body.diagnostics['0050'].code, 'access_denied')
  assert.equal(retry.body.retryAfterSeconds, 30)
  time += 30001
  await handler(request('0050'), response())
  assert.equal(calls, 2)
})

test('backend drops yesterday on day rollover even when the source or request fails', async () => {
  let time = start, fail = false
  const handler = createStockHandler({ now: () => time, fetchImpl: async () => {
    if (fail) throw Error('offline')
    return ok([item('2330')])
  } })
  await handler(request('2330'), response())
  time += 86400000
  const stale = response()
  await handler(request('2330'), stale)
  assert.deepEqual(stale.body.quotes, {})
  assert.equal(stale.body.diagnostics['2330'].code, 'no_today_quote')
  fail = true
  const offline = response()
  await handler(request('2330'), offline)
  assert.deepEqual(offline.body.quotes, {})
  assert.equal(offline.body.diagnostics['2330'].code, 'network_error')
})

test('keyless batches include both markets, with an independent index and request coalescing', async () => {
  const calls = []
  let time = start, release
  const gate = new Promise(resolve => { release = resolve })
  const handler = createStockHandler({ now: () => time, fetchImpl: async (url, options) => {
    const channels = new URL(url).searchParams.get('ex_ch')
    calls.push({ channels, options })
    await gate
    return ok(channels.includes('t00') ? [item('t00')] : [item('2330'), { c: '', z: '-' }])
  } })
  const a = response(), b = response()
  const pa = handler(request('t00,2330,2330'), a)
  const pb = handler(request('2330'), b)
  release()
  await Promise.all([pa, pb])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].channels, 'tse_t00.tw')
  assert.equal(calls[1].channels, 'tse_2330.tw|otc_2330.tw')
  assert.equal(calls[0].options.cache, 'no-store')
  assert.equal(calls[0].options.headers.Authorization, undefined)
  assert.equal(a.body.quotes.t00.provider, 'twse')
  assert.equal(a.headers['Cache-Control'], 'private, no-store')
  await handler(request('2330'), response())
  assert.equal(calls.length, 2)
  time += 10001
  await handler(request('2330'), response())
  assert.equal(calls.length, 3)
})

test('stable upstream URLs and short backend reuse avoid new source work on navigation', async () => {
  let time = start
  const urls = []
  const handler = createStockHandler({ now: () => time, fetchImpl: async url => {
    urls.push(url)
    return ok([item('2330', time)])
  } })
  const first = response()
  await handler(request('2330'), first)
  time += 6000
  await handler(request('2330'), response())
  assert.equal(urls.length, 1)
  time += 5000
  const second = response()
  await handler(request('2330'), second)
  assert.equal(urls.length, 2)
  assert.equal(urls[0], urls[1])
  assert.equal(new URL(urls[0]).searchParams.has('_'), false)
  assert.match(second.headers['Server-Timing'], /^quotes;dur=/)
})

test('verified markets replace dual-market queries, including OTC bond ETFs', async () => {
  let time = start
  const calls = []
  const handler = createStockHandler({ now: () => time, fetchImpl: async url => {
    calls.push(new URL(url).searchParams.get('ex_ch'))
    return ok([{ ...item('0050', time), ex: 'tse' }, { ...item('00719B', time), ex: 'otc' }])
  } })
  await handler(request('0050,00719B'), response())
  assert.equal(calls[0], 'tse_0050.tw|otc_0050.tw|tse_00719B.tw|otc_00719B.tw')
  time += 10001
  const res = response()
  await handler(request('0050,00719B'), res)
  assert.equal(calls[1], 'tse_0050.tw|otc_00719B.tw')
  assert.equal(res.body.quotes['00719B'].market, 'otc')
})

test('persisted market hints work on a cold server and rediscovery corrects an outdated hint within the same deadline', async () => {
  const calls = [], signals = []
  const handler = createStockHandler({ now: () => start, fetchImpl: async (url, options) => {
    const channels = new URL(url).searchParams.get('ex_ch')
    calls.push(channels); signals.push(options.signal)
    return ok(channels === 'tse_00719B.tw' ? [] : [{ ...item('00719B'), ex: 'otc' }])
  } })
  const res = response()
  await handler({ method: 'GET', query: { symbols: '00719B', markets: '00719B:tse' } }, res)
  assert.deepEqual(calls, ['tse_00719B.tw', 'tse_00719B.tw|otc_00719B.tw'])
  assert.equal(signals[0], signals[1])
  assert.equal(res.body.quotes['00719B'].market, 'otc')
  const invalid = response()
  await handler({ method: 'GET', query: { symbols: '0050', markets: '2330:tse' } }, invalid)
  assert.equal(invalid.code, 400)
  assert.equal(calls.length, 2)
})

test('partial index failure preserves stocks and respects upstream cooldown', async () => {
  let calls = 0, time = start
  const handler = createStockHandler({ now: () => time, fetchImpl: async url => {
    calls++
    return new URL(url).searchParams.get('ex_ch').includes('t00') ? { ok: false, status: 429 } : ok([item('2330')])
  } })
  const res = response()
  await handler(request('t00,2330'), res)
  assert.equal(res.code, 200)
  assert.ok(res.body.quotes['2330'])
  assert.ok(res.body.errors.t00)
  assert.equal(res.headers['Retry-After'], '60')
  const retry = response()
  await handler(request('0050'), retry)
  assert.equal(retry.code, 429)
  assert.equal(calls, 2)
  time += 60001
  await handler(request('2330'), response())
  assert.equal(calls, 3)
})

test('source failure retains old quote with original timestamps and an explicit error', async () => {
  let time = start, calls = 0
  const handler = createStockHandler({ now: () => time, fetchImpl: async () => {
    if (++calls > 1) throw Error('upstream-internal-url')
    return ok([item('2330')])
  } })
  await handler(request('2330'), response())
  time += 60000
  const res = response()
  await handler(request('2330'), res)
  assert.equal(res.body.quotes['2330'].fetchedAt, start)
  assert.equal(res.body.quotes['2330'].quoteTime, start)
  assert.ok(res.body.errors['2330'])
  assert.ok(!JSON.stringify(res.body).includes('upstream-internal-url'))
})

test('rejects invalid symbols, methods and malformed upstream responses', async () => {
  const handler = createStockHandler({ fetchImpl: async () => ({ ok: true, json: async () => ({ rtcode: '9999' }) }) })
  for (const symbols of ['', '../2330', ['2330'], Array.from({ length: 31 }, (_, i) => String(1000 + i)).join(',')]) {
    const res = response()
    await handler(request(symbols), res)
    assert.equal(res.code, 400)
  }
  const post = response()
  await handler({ method: 'POST' }, post)
  assert.equal(post.code, 405)
  const fail = response()
  await handler(request('2330'), fail)
  assert.equal(fail.code, 502)
})

test('source update, last trade and retrieval timestamps remain distinct', () => {
  const q = parseMisQuote({ ...item('2330'), trade: { z: '105', t: '09:59:50' } }, start + 5000)
  assert.equal(q.quoteTime, start)
  assert.equal(q.tradeTime, start - 10000)
  assert.equal(q.fetchedAt, start + 5000)
  assert.equal(q.basePrice, 100)
  const unknown = parseMisQuote({ c: '2330', z: '105' }, start)
  assert.equal(unknown.quoteTime, null)
  assert.equal(parseMisQuote({ c: '2330', z: '-', b: '0_110_', a: '-', y: '100' }).priceSource, 'previousClose')
})

test('quote-only ETF updates retain a recent actual execution ahead of a book estimate', () => {
  const q = parseMisQuote({ ...item('0050'), z: '-', b: '91.05_', a: '91.10_',
    trade: { z: '91.10', t: '09:59:50' } }, start + 5000)
  assert.equal(q.price, 91.10)
  assert.equal(q.priceSource, 'trade')
  assert.equal(q.tradeTime, start - 10000)
  assert.equal(q.quoteTime, start)
  const missing = parseMisQuote({ ...item('0050'), z: '-', b: '91.05_', a: '91.10_',
    trade: { z: '0', t: '09:59:50' } })
  assert.equal(missing.priceSource, 'mid')
})

test('invalid or mismatched nested trades cannot attach a false price or timestamp', () => {
  for (const t of ['-', '11:00:00']) {
    const q = parseMisQuote({ ...item('0050'), z: '-', b: '91.05_', a: '91.10_', trade: { z: '91.10', t } })
    assert.equal(q.priceSource, 'mid')
    assert.equal(q.tradeTime, null)
  }
  const q = parseMisQuote({ ...item('2330'), trade: { z: '104', t: '09:59:50' } })
  assert.equal(q.price, 105)
  assert.equal(q.tradeTime, start - 2000)
})

test('a normal older execution stays an execution instead of switching to a midpoint by age', () => {
  const now = Date.parse('2026-12-09T09:34:08+08:00')
  const sourceTime = Date.parse('2026-12-09T09:34:04+08:00')
  const q = parseMisQuote({ c: '00675L', d: '20261209', t: '09:34:04', tlong: String(sourceTime),
    z: '-', y: '208.1', b: '203.2000_203.1500_', a: '203.6000_203.7000_',
    trade: { z: '202.5', t: '09:23:40' } }, now)
  assert.equal(q.price, 202.5)
  assert.equal(q.priceSource, 'trade')
  assert.equal(q.priceTime, Date.parse('2026-12-09T09:23:40+08:00'))
  assert.equal(q.lastPrice, 202.5)
  assert.equal(q.tradeTime, Date.parse('2026-12-09T09:23:40+08:00'))
})

test('locked limit prices override older nested trades and preserve the actual execution separately', () => {
  const sourceAt = Date.parse('2026-12-09T10:00:00+08:00')
  const row = { c: '2330', d: '20261209', t: '10:00:00', tlong: String(sourceAt),
    z: '-', y: '100', u: '110', w: '90', trade: { z: '100', t: '09:00:00' } }
  const up = parseMisQuote({ ...row, b: '110_109.5_', a: '-' }, sourceAt)
  assert.equal(up.price, 110)
  assert.equal(up.priceSource, 'bid')
  assert.equal(up.isLimitUp, true)
  assert.equal(up.isLimitDown, false)
  assert.equal(up.lastPrice, 100)
  assert.equal(up.tradeTime, Date.parse('2026-12-09T09:00:00+08:00'))
  assert.equal(up.priceTime, sourceAt)
  const down = parseMisQuote({ ...row, b: '-', a: '90_90.5_', trade: { z: '110', t: '09:00:00' } }, sourceAt)
  assert.equal(down.price, 90)
  assert.equal(down.priceSource, 'ask')
  assert.equal(down.isLimitUp, false)
  assert.equal(down.isLimitDown, true)
})

test('leveraged ETF limits use exchange values, and absent books do not invent a limit price', () => {
  const q = parseMisQuote({ c: '00631L', z: '-', a: '19.75_', b: '-', y: '24.68', u: '29.61', w: '19.75' })
  assert.equal(q.price, 19.75)
  assert.equal(q.isLimitDown, true)
  const missing = parseMisQuote({ c: '2330', z: '-', a: '-', b: '-', y: '100', u: '110', w: '90' })
  assert.equal(missing.price, 100)
  assert.equal(missing.priceSource, 'previousClose')
  assert.equal(missing.isLimitUp, false)
  assert.equal(missing.isLimitDown, false)
})

test('manual refresh bypasses warm memory and edge cache, ordinary success permits short edge reuse', async () => {
  let calls = 0
  const handler = createStockHandler({ now: () => start, fetchImpl: async () => { calls++; return ok([item('2330')]) } })
  const regular = response()
  await handler(request('2330'), regular)
  assert.equal(regular.headers['Vercel-CDN-Cache-Control'], 'public, s-maxage=5, stale-while-revalidate=15')
  await handler(request('2330'), response())
  assert.equal(calls, 1)
  const manual = response()
  await handler({ method: 'GET', query: { symbols: '2330', fresh: '1' } }, manual)
  assert.equal(calls, 2)
  assert.equal(manual.headers['Vercel-CDN-Cache-Control'], 'no-store')
})

test('stale or crossed books do not replace an execution; after close keep the actual trade', () => {
  const now = Date.parse('2026-12-09T09:34:08+08:00')
  const row = { c: '00675L', d: '20261209', t: '09:34:04',
    tlong: String(Date.parse('2026-12-09T09:34:04+08:00')), z: '-', y: '208.1',
    b: '203.2_', a: '203.6_', trade: { z: '202.5', t: '09:23:40' } }
  for (const modified of [{ tlong: String(now - 120000) }, { b: '204_' }]) {
    const q = parseMisQuote({ ...row, ...modified }, now)
    assert.equal(q.priceSource, 'trade')
    assert.equal(q.priceTime, Date.parse('2026-12-09T09:23:40+08:00'))
  }
  const afterClose = parseMisQuote(row, Date.parse('2026-12-09T14:00:00+08:00'))
  assert.equal(afterClose.price, 202.5)
  assert.equal(afterClose.priceSource, 'trade')
})

test('backend cache accepts newer source updates without regressing the known execution', async () => {
  let time = start, calls = 0
  const handler = createStockHandler({ now: () => time, fetchImpl: async () => {
    calls++
    return ok(calls === 1 ? [item('2330')] : [{ ...item('2330', time), z: '-', trade: { z: '104', t: '09:58:00' } }])
  } })
  const first = response()
  await handler(request('2330'), first)
  time += 10001
  const second = response()
  await handler(request('2330'), second)
  assert.equal(second.body.quotes['2330'].quoteTime, time)
  assert.equal(second.body.quotes['2330'].tradeTime, first.body.quotes['2330'].tradeTime)
  assert.equal(second.body.quotes['2330'].price, 105)
})

test('CTBC closing trial book cannot overwrite the last actual execution with the limit floor', () => {
  const at = Date.parse('2026-12-16T13:28:00+08:00')
  const base = { c: '2891', n: '中信金', d: '20261216', t: '13:28:00', tlong: String(at),
    z: '-', y: '55.3', u: '60.8', w: '49.8', ts: '1', pz: '49.8',
    trade: { z: '55.5', t: '13:24:59' } }
  for (const b of ['-', '0.0000_']) {
    const q = parseMisQuote({ ...base, b, a: '49.8_' }, at)
    assert.equal(q.price, 55.5)
    assert.equal(q.priceSource, 'trade')
    assert.equal(q.priceTime, Date.parse('2026-12-16T13:24:59+08:00'))
    assert.equal(q.isTrial, true)
    assert.equal(q.isLimitDown, false)
  }
  const noExecution = parseMisQuote({ ...base, trade: undefined, b: '-', a: '49.8_' }, at)
  assert.equal(noExecution.price, 55.3)
  assert.equal(noExecution.priceSource, 'previousClose')
  assert.equal(noExecution.isLimitDown, false)
  const realLock = parseMisQuote({ ...base, ts: '0', t: '13:20:00', b: '-', a: '49.8_' }, at)
  assert.equal(realLock.price, 49.8)
  assert.equal(realLock.isLimitDown, true)
})

test('retaining a newer execution during trial does not re-enable false limit detection', async () => {
  const at = Date.parse('2026-12-16T13:24:59+08:00')
  let time = at, calls = 0
  const handler = createStockHandler({ now: () => time, fetchImpl: async () => {
    calls++
    return ok([{ c: '2891', d: '20261216', t: calls === 1 ? '13:24:59' : '13:28:00', tlong: String(time),
      z: calls === 1 ? '55.5' : '-', b: calls === 1 ? '55.4_' : '-', a: calls === 1 ? '55.6_' : '49.8_',
      u: '60.8', w: '49.8', y: '55.3',
      ts: calls === 1 ? '0' : '1', trade: calls === 1 ? undefined : { z: '55.4', t: '13:20:00' } }])
  } })
  const first = response()
  await handler(request('2891'), first)
  assert.equal(first.body.quotes['2891'].price, 55.5)
  time = Date.parse('2026-12-16T13:28:00+08:00')
  const second = response()
  await handler(request('2891'), second)
  assert.equal(second.body.quotes['2891'].price, 55.5)
  assert.equal(second.body.quotes['2891'].tradeTime, at)
  assert.equal(second.body.quotes['2891'].isLimitDown, false)
  assert.equal(second.body.quotes['2891'].isTrial, true)
})
