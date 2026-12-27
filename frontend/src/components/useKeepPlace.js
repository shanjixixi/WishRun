import { useEffect, useRef, useState } from 'react'
import { keepPlace, takePlace } from '../lib/page-build.js'

/**
 * #481 For a view that knows more about where the user is than App does (a tab, a position in a list). `read` is called
 * when the page is about to load a new frontend; what it returns is handed to the same view of the next page.
 *
 * Returns what the page before this one left, or null. The first mount gets it, once: opened again later, a view starts
 * as it always does. The view checks that it still fits (same card, same topic).
 */
export default function useKeepPlace(name, read) {
  const [left] = useState(() => takePlace(name))
  const latest = useRef(read)
  useEffect(() => { latest.current = read })
  useEffect(() => keepPlace(name, () => latest.current()), [name])
  return left
}
