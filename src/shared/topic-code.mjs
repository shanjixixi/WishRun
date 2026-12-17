// Topic numbers: every topic gets a permanent sequential number (topics.number, never reused) shown as T-01, T-02 …
// One formatting / parsing entry point for the kernel (db search, orchestrator events and logs, webhook bodies).

/** 1..99 → T-01..T-99 (two digits), 100 and up as they are; anything that is not a positive integer → ''. */
export function formatTopicCode(number) {
  const n = Number(number)
  if (!Number.isSafeInteger(n) || n <= 0) return ''
  return `T-${n < 10 ? `0${n}` : n}`
}

/**
 * A search query that names a topic number: T-70 / t-70 / T70 / #70 / 70 / T-070 → 70; anything else → 0. Only the
 * whole query (surrounding whitespace aside) counts, so digits inside a title are never taken for a number.
 */
export function parseTopicNumberQuery(query) {
  const m = /^(?:t-?|#)?0*(\d{1,9})$/i.exec(String(query ?? '').trim())
  if (!m) return 0
  const n = Number(m[1])
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

/** The locator fields events, kernel log lines and webhook bodies carry; no number → 0 / '' (never a T-00 placeholder). */
export function topicLocatorFields(topic) {
  const n = Number(topic?.number)
  const number = Number.isSafeInteger(n) && n > 0 ? n : 0
  return { topicNumber: number, topicCode: formatTopicCode(number) }
}
