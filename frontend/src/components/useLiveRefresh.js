import { useEffect, useRef } from 'react'
import { subscribeWorkbenchRefresh } from '../lib/api.js'

/**
 * #481 For a view that reads data of its own, besides the state snapshot: `reload` is called when that data may be out
 * of date although no event said so (the page came back after a while, the stream was down, the kernel was restarted).
 * Only while the view is mounted and `active`: what is not on screen is read when it is opened.
 *
 * `reload` replaces data in place. It must not touch what the user is doing: tab, scroll position, input.
 */
export default function useLiveRefresh(reload, active = true) {
  const latest = useRef(reload)
  useEffect(() => { latest.current = reload })
  useEffect(() => (active ? subscribeWorkbenchRefresh(({ resync }) => { if (resync) latest.current() }) : undefined), [active])
}
