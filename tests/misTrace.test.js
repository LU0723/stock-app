import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { observeMisRequest } from '../server/misTrace.js'

const request = () => ({ origin: 'https://mis.twse.com.tw' })
const emit = (name, event) => channel(name).publish(event)
const tick = () => new Promise(resolve => setImmediate(resolve))

test('a request sent before timeout is classified separately from a request not yet sent', async () => {
  for (const sent of [true, false]) {
    const samples = []
    await assert.rejects(observeMisRequest(async () => {
      const req = request()
      emit('undici:request:create', { request: req })
      if (sent) {
        emit('undici:client:sendHeaders', { request: req, socket: { remoteAddress: '192.0.2.1', remoteFamily: 'IPv4' } })
        emit('undici:request:bodySent', { request: req })
      }
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' })
    }, samples), /timeout/)
    assert.equal(samples.length, 1)
    assert.equal(samples[0].stage, sent ? 'waiting_response_headers' : 'before_request_sent')
    assert.equal(samples[0].headersMs, undefined)
    assert.equal(typeof samples[0].createdMs, 'number')
    if (sent) assert.equal(samples[0].peer, '192.0.2.1')
  }
})

test('diagnostic events stay associated with the right request under concurrent fetches', async () => {
  const first = [], second = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  const pending = observeMisRequest(async mark => {
    const req = request()
    emit('undici:request:create', { request: req })
    await gate
    emit('undici:client:sendHeaders', { request: req })
    emit('undici:request:bodySent', { request: req })
    emit('undici:request:headers', { request: req, response: { statusCode: 200 } })
    mark('bodyMs')
    return 7
  }, first)
  await tick()
  await observeMisRequest(async () => {
    const req = request()
    emit('undici:request:create', { request: req })
  }, second)
  release()
  assert.equal(await pending, 7)
  assert.equal(first[0].stage, 'complete')
  assert.equal(first[0].peakActive, 2)
  assert.equal(second[0].stage, 'before_request_sent')
  assert.equal(second[0].sentMs, undefined)
})

test('unrelated requests and malformed diagnostic events do not affect trace or fetch outcome', async () => {
  const samples = []
  assert.equal(await observeMisRequest(async mark => {
    emit('undici:request:create', { request: { origin: 'https://unrelated.example' } })
    emit('undici:request:create', {})
    mark('fetchHeadersMs')
    mark('bodyMs')
    return 'unchanged'
  }, samples), 'unchanged')
  assert.equal(samples[0].createdMs, undefined)
  assert.equal(samples[0].stage, 'complete')
})

test('connection counters are read without exposing socket objects or modifying the outcome', async () => {
  const samples = []
  const socket = { remoteAddress: '192.0.2.1', remoteFamily: 'IPv4', bytesWritten: 100, bytesRead: 40 }
  await observeMisRequest(async mark => {
    const req = request()
    emit('undici:request:create', { request: req })
    emit('undici:client:sendHeaders', { request: req, socket })
    socket.bytesWritten += 250
    socket.bytesRead += 600
    emit('undici:request:bodySent', { request: req })
    mark('bodyMs')
  }, samples)
  assert.equal(samples[0].connectionBytesWrittenSinceAssigned, 250)
  assert.equal(samples[0].connectionBytesReadSinceAssigned, 600)
  assert.equal(samples[0].socket, undefined)
})

test('event-loop measurement detects a deliberate local stall without changing the wrapped result', async () => {
  const samples = []
  const result = await observeMisRequest(async () => {
    await sleep(40)
    const until = performance.now() + 70
    while (performance.now() < until) { /* Controlled local stall, no network. */ }
    await sleep(40)
    return 'unchanged'
  }, samples)
  assert.equal(result, 'unchanged')
  assert.ok(samples[0].eventLoopSamples > 0)
  assert.ok(samples[0].eventLoopMaxIntervalMs >= 50)
})
