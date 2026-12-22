import fs from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { TW_CLIENT_TIMEOUT_MS } from '../src/utils/twRequest.js'

const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('Usage: node scripts/diagnose-mis-production.mjs [--mode compare|current] [--rounds 12]')
  console.log('Only runs on Taipei weekdays 09:00–13:30. Uses the existing MIS proxy and timeout.')
  process.exit(0)
}
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const mode = option('--mode', 'compare')
const rounds = Number(option('--rounds', '12'))
if (!['compare', 'current'].includes(mode) || !Number.isInteger(rounds) || rounds < 2 || rounds > 60) {
  throw new Error('mode must be compare or current; rounds must be an integer from 2 to 60')
}
const taipeiClock = () => {
  const date = new Date(Date.now() + 8 * 60 * 60 * 1000)
  const minute = date.getUTCHours() * 60 + date.getUTCMinutes()
  return { time: date.toISOString().slice(0, 19) + '+08:00',
    active: date.getUTCDay() > 0 && date.getUTCDay() < 6 && minute >= 9 * 60 && minute < 13 * 60 + 30 }
}
if (!taipeiClock().active) {
  console.log(JSON.stringify({ stopped: 'outside_taipei_trading_hours', ...taipeiClock(), requestsSent: 0 }))
  process.exit(0)
}

const directory = new URL('../.vercel/diagnostics/', import.meta.url)
fs.mkdirSync(directory, { recursive: true })
const output = new URL(`mis-production-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`, directory)
console.log(`Evidence file: ${fileURLToPath(output)}`)
const symbols = ['0050', '00981A', '00403A', '00719B', '00685L', '00663L', '00675L', '00631L']
const markets = symbols.map(symbol => `${symbol}:${symbol === '00719B' ? 'otc' : 'tse'}`).sort().join(',')
for (let index = 0; index < rounds; index++) {
  if (!taipeiClock().active) break
  const profile = mode === 'compare' ? ['current', 'legacy', 'legacy', 'current'][index % 4] : 'current'
  const started = Date.now()
  const taipeiStarted = taipeiClock().time
  let row, stop = false
  try {
    const query = new URLSearchParams({ symbols: symbols.join(','), markets, fresh: '1', trace: '1', profile })
    const response = await fetch('https://stock-app-gilt-xi.vercel.app/api/stock?' + query,
      { signal: AbortSignal.timeout(TW_CLIENT_TIMEOUT_MS) })
    const data = await response.json()
    row = { index, profile, at: new Date(started).toISOString(), taipei: taipeiStarted,
      elapsedMs: Date.now() - started, status: response.status, diagnostics: data.diagnostics,
      telemetry: data.telemetry, quoteCount: Object.keys(data.quotes ?? {}).length }
    const failures = Object.values(data.diagnostics ?? {})
    stop = !data.telemetry || [403, 429].includes(response.status) ||
      failures.some(item => ['rate_limited', 'access_denied'].includes(item.code)) ||
      (!row.quoteCount && failures.length > 0 && failures.every(item => item.code === 'no_today_quote'))
  } catch (error) {
    row = { index, profile, at: new Date(started).toISOString(), taipei: taipeiStarted,
      elapsedMs: Date.now() - started, error: error.name, cause: error.cause?.code }
  }
  fs.appendFileSync(output, JSON.stringify(row) + '\n')
  console.log(JSON.stringify(row))
  if (stop) break
  if (index + 1 < rounds) await sleep(Math.max(0, 20_000 - (Date.now() - started)))
}
