import { useCallback, useEffect, useRef, useState } from 'react'
import { openWorkbenchStream, remoteAccess, subscribeWorkbenchRefresh } from '../lib/api.js'

export function useRemoteStatus() {
  const [data, setData] = useState(null)
  const [failed, setFailed] = useState(false)
  const pending = useRef(null)
  const refresh = useCallback(async () => {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    try {
      const next = await remoteAccess('', null, controller.signal)
      if (!controller.signal.aborted) { setData(next); setFailed(false) }
    } catch {
      if (!controller.signal.aborted) setFailed(true)
    }
  }, [])
  useEffect(() => {
    refresh()
    const close = openWorkbenchStream(event => { if (event.type === 'core.remote.updated') refresh() })
    const unsubscribe = subscribeWorkbenchRefresh(refresh)
    return () => { pending.current?.abort(); close(); unsubscribe() }
  }, [refresh])
  const phase = data?.tunnel.phase
  useEffect(() => {
    if (!['starting', 'verifying', 'reconnecting'].includes(phase)) return
    const timer = setInterval(refresh, 1500)
    return () => clearInterval(timer)
  }, [phase, refresh])
  return { data, failed, refresh }
}
