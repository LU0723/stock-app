import { AsyncLocalStorage } from 'node:async_hooks'
import { channel } from 'node:diagnostics_channel'

// Observe Node's existing fetch; never replace its dispatcher, headers or signal.
const context = new AsyncLocalStorage()
const requests = new WeakMap()
const active = new Set()
const instance = `${process.pid}-${Date.now().toString(36)}`

function subscribe(name, receive) {
  channel(name).subscribe(event => {
    // Diagnostic listeners run inside Undici and must never affect its request.
    try { receive(event) } catch { /* observability must not interrupt fetch */ }
  })
}

subscribe('undici:request:create', ({ request }) => {
  const trace = context.getStore()
  if (!trace || String(request.origin) !== 'https://mis.twse.com.tw') return
  requests.set(request, trace)
  trace.mark('createdMs')
})
subscribe('undici:client:sendHeaders', ({ request, socket }) => {
  const trace = requests.get(request)
  if (!trace) return
  trace.mark('sentMs')
  trace.peer = socket?.remoteAddress
  trace.peerFamily = socket?.remoteFamily
})
subscribe('undici:request:bodySent', ({ request }) => requests.get(request)?.mark('writeCompleteMs'))
subscribe('undici:request:headers', ({ request, response }) => {
  const trace = requests.get(request)
  if (!trace) return
  trace.mark('headersMs')
  trace.httpStatus = response.statusCode
})
subscribe('undici:request:trailers', ({ request }) => requests.get(request)?.mark('wireBodyMs'))
subscribe('undici:request:error', ({ request, error }) => {
  const trace = requests.get(request)
  if (!trace) return
  trace.mark('wireErrorMs')
  trace.wireError = error.code ?? error.name
})

function snapshot(trace) {
  const stage = trace.times.bodyMs !== undefined ? 'complete'
    : trace.times.bodyReceivedMs !== undefined || trace.times.wireBodyMs !== undefined ? 'body_received'
    : trace.times.headersMs !== undefined || trace.times.fetchHeadersMs !== undefined ? 'waiting_body'
      : trace.times.writeCompleteMs !== undefined ? 'waiting_response_headers'
        : trace.times.sentMs !== undefined ? 'socket_assigned_before_write_complete'
        : trace.times.createdMs !== undefined ? 'before_request_sent' : 'transport_unobserved'
  return { instance, stage, elapsedMs: trace.elapsed(), ...trace.times,
    httpStatus: trace.httpStatus, wireError: trace.wireError, peer: trace.peer, peerFamily: trace.peerFamily,
    activeAtStart: trace.activeAtStart, peakActive: trace.peakActive }
}

export async function observeMisRequest(read, samples) {
  const started = performance.now()
  const trace = {
    times: {}, activeAtStart: active.size + 1, peakActive: active.size + 1,
    elapsed: () => Math.round((performance.now() - started) * 10) / 10,
    mark(name) { if (this.times[name] === undefined) this.times[name] = this.elapsed() },
  }
  active.add(trace)
  for (const current of active) current.peakActive = Math.max(current.peakActive, active.size)
  try {
    return await context.run(trace, () => read(name => trace.mark(name)))
  } finally {
    samples.push(snapshot(trace))
    active.delete(trace)
  }
}

export const misRuntime = () => ({ node: process.version, undici: process.versions.undici ?? null,
  region: process.env.VERCEL_REGION ?? 'local', instance })
