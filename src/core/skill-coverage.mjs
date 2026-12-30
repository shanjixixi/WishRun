// Read-only projection for the workbench. Never ingest inbox drops or return prompt lines / absolute paths.
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { ensureAdhocWorkspace } from './project-setup.mjs'
import {
  formatSkillIndex, listWorktreeSkills, skillOrigin, SKILLS_ROOT, SKILL_INDEX_MAX_CHARS,
  unshadowedGlobalSkills, worktreeHead,
} from './skill-ledger.mjs'
import {
  createSkillLibrary, formatGlobalSkillIndex, GLOBAL_SKILL_INDEX_MAX_CHARS, GLOBAL_SKILLS_DIRNAME,
} from './skill-library.mjs'

// The formatters own ordering, clipping, prefix selection and the space reserved for omission notices.
export function skillIndexCoverage(skills, global = false) {
  const budget = global ? GLOBAL_SKILL_INDEX_MAX_CHARS : SKILL_INDEX_MAX_CHARS
  const render = global ? formatGlobalSkillIndex : formatSkillIndex
  const listed = []
  const chars = render(skills, budget, id => listed.push(id)).length
  const omitted = skills.slice(listed.length).map(s => global ? s.name : s.dir)
  return { budget, chars, total: skills.length, listed, omitted, reason: omitted.length ? 'max_chars' : '' }
}

// One cold-start snapshot, one row per scope/directory/version. An explicit read can bypass the index.
// There is no trusted event stream for reads, adoption or verified results yet.
export function skillEvidence(sampledAt, candidates, eligible, indexed) {
  const unknown = { count: null, total: eligible, unknown: eligible }
  return {
    sampledAt,
    eligible: { count: eligible, total: candidates, unknown: 0 },
    indexed: { count: indexed, total: eligible, unknown: 0 },
    read: { ...unknown }, adopted: { ...unknown }, verified: { ...unknown },
  }
}

// Disk snapshots can differ from HEAD or have no Git history at all. Hash the whole directory,
// including relative names and executable bits. Never follow links or report a partial hash.
async function directoryDigest(root, remaining) {
  const hash = createHash('sha256')
  async function visit(path) {
    if (--remaining.entries < 0) throw new Error('entry limit')
    const file = join(root, path)
    const stat = await lstat(file)
    if (stat.isDirectory()) {
      hash.update(JSON.stringify(['dir', path]))
      for (const child of (await readdir(file)).sort()) await visit(path ? `${path}/${child}` : child)
    } else {
      if (!stat.isFile() || (remaining.bytes -= stat.size) < 0) throw new Error('not a regular file or size limit')
      const data = await readFile(file)
      hash.update(JSON.stringify(['file', path, stat.mode & 0o111, data.length])).update(data)
    }
  }
  try {
    await visit('')
    return `sha256:${hash.digest('hex')}`
  } catch {
    return null
  }
}

async function diskSkills(project, card, team, scan, remaining) {
  try {
    const root = project.systemKey === 'adhoc' && card
      ? ensureAdhocWorkspace(project.repoPath, card.number, { create: false })
      : card?.worktreePath || project.repoPath
    if (!root || !lstatSync(root).isDirectory()) return null
    for (const path of ['.agents', SKILLS_ROOT]) {
      const stat = lstatSync(join(root, path), { throwIfNoEntry: false })
      if (stat && !stat.isDirectory()) return null
    }
    const { skills, error } = listWorktreeSkills(root, { scan })
    if (error) return null
    const sha = skills.length ? await worktreeHead(root) : ''
    for (const skill of skills) {
      const known = sha && sha === team?.tipSha && team.skills.find(s => s.dir === skill.dir)
      const origin = sha && !known && await skillOrigin(root, sha, skill.dir)
      skill.sha = sha
      skill.sourceCard = known?.sourceCard ?? origin?.card ?? null
      skill.sourceSha = known?.sourceSha || origin?.sha || ''
      skill.digest = await directoryDigest(join(root, SKILLS_ROOT, skill.dir), remaining)
    }
    return skills
  } catch {
    return null
  }
}

export async function inspectSkillLedger({ db, project, team, todoId, dataDir, sampledAt }) {
  const card = todoId ? db.getTodo(todoId) : null
  if (!project || (todoId && card?.projectId !== project.id)) return null
  const page = db.listTodosPage({ projectId: project.id, projection: 'summary', limit: 200 })
  const cards = page.todos.map(({ id, number, title }) => ({ id, number, title }))
  if (card && !cards.some(c => c.id === card.id)) cards.unshift({ id: card.id, number: card.number, title: card.title })
  const live = Boolean(card || project.mode === 'workspace')
  const localScan = live ? {} : team?.scan || {}
  const globalScan = {}
  const remaining = { bytes: 32 * 1024 * 1024, entries: 4096 }
  const globalOnly = !card && (!project.repoPath || project.systemKey === 'adhoc')
  const local = globalOnly ? [] : live ? await diskSkills(project, card, team, localScan, remaining) : team?.skills
  const lib = createSkillLibrary({ dataDir })
  const entries = lib.listGlobalSkills({ scan: globalScan })
  const unavailable = !local || (!globalOnly && !live && !team?.index) || localScan.error || globalScan.error
  const scope = card ? 'card' : globalOnly ? 'global' : live ? 'workspace' : 'default'
  const approved = entries.filter(s => s.status === 'approved')
  const eligible = unshadowedGlobalSkills(local, approved)
  const localIndex = live || globalOnly ? skillIndexCoverage(local || []) : team?.index
  const globalIndex = skillIndexCoverage(eligible, true)
  const global = []
  for (const entry of entries) {
    const { name, description, status, sourceTodoId, projectId, aliases, replaces, replacedBy, parseFailed, modifiedSinceApproval } = entry
    const shadowedBy = status === 'approved' && !unavailable ? local.filter(s => s.name === name).map(s => s.dir) : []
    global.push({
      dir: name, name, description, status, sourceTodoId, projectId, modifiedSinceApproval,
      sourceCard: cards.find(c => c.id === sourceTodoId)?.number ?? null,
      aliases, replaces, replacedBy, parseFailed,
      digest: await directoryDigest(join(lib.root, name), remaining),
      source: 'global', directory: `${GLOBAL_SKILLS_DIRNAME}/${name}`,
      shadowedBy,
      indexed: unavailable ? null : globalIndex.listed.includes(name),
    })
  }
  const visible = unavailable ? [] : [
    ...local.map(s => ({
      ...s, source: live ? 'worktree' : 'repository', directory: `${SKILLS_ROOT}/${s.dir}`,
      sha: live ? s.sha : team.tipSha, indexed: localIndex.listed.includes(s.dir),
      shadows: approved.some(g => g.name === s.name),
    })),
    ...global.filter(s => s.status === 'approved' && !s.shadowedBy.length),
  ]
  return {
    scope, todoId: card?.id || '', cards, moreCards: page.hasMore, global, visible, localScan, globalScan,
    index: unavailable ? null : { local: localIndex, global: globalIndex },
    evidence: unavailable ? null : skillEvidence(sampledAt, local.length + entries.length, visible.length,
      localIndex.listed.length + globalIndex.listed.length),
  }
}
