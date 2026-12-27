// #466 node --test reporter behind the live count on a card whose gate is running. scripts/run-tests.mjs adds it when the
// gate asks for progress (IC_GATE_PROGRESS_DIR), src/core/gate-runner.mjs reads the lines while they arrive.
//
// One JSON line per finished test file, from the `test:summary` its process reports:
//   {"type":"file","file":<path>,"passed":n,"failed":n,"skipped":n,"cancelled":n}
// Its counts are those of the final totals: a suite or the file itself is no test. The summary of the whole run has no
// `file` and is left out, or everything would count twice. A file that dies before its summary never gets a line.
//
// Node reports files in a fixed order, so the lines of quick files wait for a slow one before them. The count can lag
// behind, it is never ahead.
const count = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0)

export function progressLine(event) {
  if (event?.type !== 'test:summary' || !event.data?.file) return ''
  const { passed, failed, skipped, cancelled } = event.data.counts ?? {}
  return `${JSON.stringify({
    type: 'file', file: String(event.data.file), passed: count(passed), failed: count(failed), skipped: count(skipped), cancelled: count(cancelled),
  })}\n`
}

export default async function * gateProgressReporter(source) {
  for await (const event of source) {
    const line = progressLine(event)
    if (line) yield line
  }
}
