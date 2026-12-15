// Lightweight structured logger for infinite-code CLI, server, and scripts (zero third-party deps).

/** Console logger with a fixed `[infinite-code]` prefix; `data` is printed as one JSON tail. */
export function createLogger({ write = line => process.stdout.write(line + '\n'), prefix = 'infinite-code' } = {}) {
  const out = (level, message, data) => {
    const tail = data === undefined ? '' : ' ' + JSON.stringify(data)
    write(`${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${prefix}] ${message}${tail}`)
  }
  return {
    info: (m, d) => out('info', m, d),
    warn: (m, d) => out('warn', m, d),
    error: (m, d) => out('error', m, d),
  }
}
