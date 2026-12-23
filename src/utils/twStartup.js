const PRIORITY_KEYS = ['watch1', 'watch2']
const REMAINING_KEYS = ['watch3', 'watch4', 'watch5']

export function twStartupSymbols(holdings = [], watchlist = {}) {
  const symbolsIn = keys => keys.flatMap(key => (watchlist[key]?.items ?? []).map(item => item.symbol))
  const priority = [...new Set([
    ...holdings.map(item => item.symbol), ...symbolsIn(PRIORITY_KEYS),
  ].filter(Boolean))]
  const first = new Set(priority)
  const remaining = [...new Set(symbolsIn(REMAINING_KEYS).filter(symbol => symbol && !first.has(symbol)))]
  return { priority, remaining }
}

export async function loadTwStartupQuotes({ holdings, watchlist, fetchQuotes, onUpdate, onPrioritySettled }) {
  const { priority, remaining } = twStartupSymbols(holdings, watchlist)
  const errors = []
  async function read(symbols, background) {
    if (!symbols.length) return
    try { await fetchQuotes(symbols, false, { onUpdate, background }) }
    catch (error) {
      if (error.quotes) onUpdate?.(error.quotes)
      errors.push(error)
    }
  }
  // A completed attempt includes partial failures. Never leave the later
  // categories behind a success-only gate or wait for an automatic retry.
  await read(priority, false)
  onPrioritySettled?.()
  await read(remaining, true)
  return { errors }
}
