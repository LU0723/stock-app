import { useEffect, useRef, useState } from 'react'
import { taiwanSession, twRefreshInterval } from '../utils/twMarket'

// Re-evaluate persisted prices at Taipei midnight and when returning to the app.
export function useTwQuoteDay() {
  const [day, setDay] = useState(() => taiwanSession().date)
  useEffect(() => {
    const update = () => setDay(taiwanSession().date)
    const timer = setInterval(update, 20_000)
    document.addEventListener('visibilitychange', update)
    window.addEventListener('pageshow', update)
    window.addEventListener('focus', update)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener('pageshow', update)
      window.removeEventListener('focus', update)
    }
  }, [])
  return day
}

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
