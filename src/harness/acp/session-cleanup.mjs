import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

export function probeDirectory(workspace) {
  const cwd = resolve(workspace, '.acp-probe')
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  return cwd
}

// Only a throwaway probe owns its history. Ordinary retirement releases resources
// without deleting history. Agents like Hermes advertise neither operation.
export async function releaseSession(request, caps, sessionId, { probe = false, log = console } = {}) {
  if (!sessionId) return
  for (const action of ['close', 'delete']) {
    if (!caps?.[action] || (action === 'delete' && !probe)) continue
    try {
      await request(`session/${action}`, { sessionId }, { timeoutMs: 2000 })
    } catch (err) {
      if (err?.code !== -32002) log.warn?.(`[acp] session/${action} failed`, { code: err?.code })
    }
  }
}
