import { useEffect, useRef } from 'react'
import { taiwanSession, twRefreshInterval } from '../utils/twMarket'

export function useTwAutoRefresh(callback, symbolsKey, enabled = true) {
  const callbackRef = useRef(callback)
  callbackRef.current = callback
  useEffect(() => {
    if (!enabled) return
    let stopped = false, running = false, timer
    const interval = twRefreshInterval()
    async function run(wake = false) {
      clearTimeout(timer)
      if (stopped || running) return
      if (document.visibilityState !== 'hidden' && navigator.onLine !== false && (wake || taiwanSession().active)) {
        running = true
        try { await callbackRef.current() } catch { /* caller owns the error UI */ }
        finally { running = false }
      }
      if (!stopped) timer = setTimeout(() => run(), interval)
    }
    const resume = () => { if (document.visibilityState !== 'hidden') run(true) }
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('focus', resume)
    window.addEventListener('pageshow', resume)
    window.addEventListener('online', resume)
    run(true)
    return () => {
      stopped = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('focus', resume)
      window.removeEventListener('pageshow', resume)
      window.removeEventListener('online', resume)
    }
  }, [symbolsKey, enabled])
}
