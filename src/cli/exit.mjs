// #93: exit a CLI process only after everything it wrote to stdout/stderr has been handed to the OS.
//
// On macOS a stdout/stderr that is a pipe is an asynchronous libuv stream (Node docs, "A note on process I/O":
// pipes are synchronous on Linux only, so Linux CI never shows this): write() pushes
// what the kernel pipe buffer accepts right away and queues the rest inside the process. process.exit() does not
// wait for that queue, so the tail is silently dropped. Measured (evidence/k93/root-cause.md): Node 22.13.0 /
// libuv 1.49.2 cuts every write after the first 8192 bytes, Node 22.23.2 / libuv 1.51.0 after 65536 bytes.
// Files and TTYs are synchronous and unaffected, which is why `main.mjs --rpc get-state > out.json` always worked.
//
// The fix waits for the write callback of a zero-length write queued behind everything already written: the
// stream completes writes in order, so its callback means every earlier byte has left the process. No timer or
// retry is involved; a closed/destroyed stream (reader went away, EPIPE) resolves immediately so exit never hangs.

/** Resolves once every byte already written to `stream` has been handed to the OS (or the stream is gone). */
export function flushStream(stream) {
  return new Promise(resolve => {
    if (!stream || stream.destroyed || stream.writable === false || stream.writableEnded) return resolve()
    try {
      stream.write('', () => resolve())
    } catch {
      resolve()
    }
  })
}

/** Flush stdout + stderr, then process.exit(code). Use instead of a bare process.exit() after CLI output. */
export async function flushAndExit(code = 0, { streams = [process.stdout, process.stderr], exit = c => process.exit(c) } = {}) {
  await Promise.all(streams.map(flushStream))
  return exit(code)
}
