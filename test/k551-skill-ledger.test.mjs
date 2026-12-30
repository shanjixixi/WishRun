// @tier integration @area knowledge settings
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import { skillIndexCoverage } from '../src/core/skill-coverage.mjs'
import { createSkillLibrary, formatGlobalSkillIndex } from '../src/core/skill-library.mjs'
import { formatSkillIndex, listWorktreeSkills } from '../src/core/skill-ledger.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const now = 1_800_000_000_000
const body = (name, relations = '') => `---\nname: ${name}\ndescription: ${'x'.repeat(99)}\n${relations}---\nPRIVATE-BODY\n`
function setup(t) {
  const { root, defer } = tempDir(t, 'ic-k551-ledger-')
  const dataDir = join(root, 'data')
  const repoPath = join(root, 'atlas')
  mkdirSync(repoPath)
  const git = (...args) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  const commit = subject => {
    git('add', '.')
    git('-c', 'user.email=demo@example.com', '-c', 'user.name=Demo', 'commit', '-qm', subject)
    return git('rev-parse', 'HEAD')
  }
  const add = (dir, text = body(dir), path = repoPath) => {
    const folder = join(path, '.agents', 'skills', dir)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), text)
    return folder
  }
  const core = createOrchestrator({ dataDir, workspaceDir: root, clock: () => now, startupRecovery: false, drainOnStartup: false })
  defer(() => core.dispose())
  const project = core.db.createProject({ name: 'atlas', repoPath, defaultBranch: 'main' })
  const card = core.db.createTodo({ projectId: project.id, title: 'Atlas', worktreePath: repoPath })
  const lib = createSkillLibrary({ dataDir })
  const install = (name, status = 'approved') => {
    lib.writeGlobalSkill({ name, content: body(name), projectId: project.id, sourceTodoId: card.id })
    return lib.reviewGlobalSkill({ name, status })
  }
  const read = (todoId = '', opts) => core.dispatchRpc('list-team-skills', { projectId: project.id, includeLedger: true, todoId }, opts)
  return { root, repoPath, git, commit, add, core, project, card, lib, install, read }
}

test('#551 default tip, card disk and global versions are distinct, read-only and include companion files', async t => {
  const { git, add, commit, project, card, lib, install, read, root } = setup(t)
  const folder = add('map', body('atlas', 'aliases: [north, south]\nreplaces:\n  - old-map\nreplaced_by: map-v2\n'))
  const first = commit('feat(#12): atlas')
  const global = install('print')
  const drop = join(lib.inboxDirFor(card.id), 'new-skill')
  mkdirSync(drop, { recursive: true })
  writeFileSync(join(drop, 'SKILL.md'), body('new-skill'))
  const before = await read()
  const version = before.teamSkills[0].skills[0]
  assert.equal(version.digest, 'git-tree:' + git('rev-parse', 'main:.agents/skills/map'))
  assert.equal(version.sourceSha, first)
  assert.equal(version.sourceCard, 12)
  assert.deepEqual([version.aliases, version.replaces, version.replacedBy], [['north', 'south'], ['old-map'], ['map-v2']])
  assert.equal(before.ledger.global[0].sourceTodoId, card.id)
  assert.equal(before.ledger.global[0].sourceCard, card.number)
  assert.match(before.ledger.global[0].digest, /^sha256:[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(before).includes(root))
  assert.ok(!JSON.stringify(before).includes('PRIVATE-BODY'))
  assert.ok(existsSync(join(drop, 'SKILL.md')))
  assert.equal(lib.getGlobalSkill('new-skill'), null)
  assert.equal(before.ledger.global.length, 1)
  assert.equal((await read('', { identity: { sessionId: 'worker' } })).ledger, undefined)

  version.aliases.pop()
  const live = await read(card.id)
  const initial = live.ledger.visible[0]
  assert.equal(initial.sha, first)
  assert.equal(initial.directory, '.agents/skills/map')
  assert.equal(initial.source, 'worktree')
  assert.equal(live.teamSkills[0].cached, true)
  assert.deepEqual(live.teamSkills[0].skills[0].aliases, ['north', 'south'])
  writeFileSync(join(folder, 'check.js'), 'new script')
  writeFileSync(join(global.path, '..', 'template.txt'), 'new template')
  add('draft')
  const dirty = await read(card.id)
  assert.equal(dirty.teamSkills[0].projectId, project.id)
  assert.deepEqual(dirty.teamSkills[0].skills.map(s => s.dir), ['map'])
  assert.deepEqual(dirty.ledger.visible.map(s => s.dir), ['draft', 'map', 'print'])
  assert.notEqual(dirty.ledger.visible[1].digest, initial.digest)
  assert.notEqual(dirty.ledger.global[0].digest, before.ledger.global[0].digest)
  assert.equal(dirty.ledger.global[0].status, 'approved')
  assert.equal(dirty.teamSkills[0].skills[0].digest, version.digest)
  const tip = commit('feat(#34): companion files')
  const updated = (await read()).teamSkills[0].skills.find(s => s.dir === 'map')
  assert.notEqual(updated.digest, version.digest)
  assert.equal(updated.sha, tip)
  assert.equal(updated.sourceSha, first)
  assert.equal(updated.sourceCommit, first.slice(0, 12))
  assert.equal(updated.sourceCard, 12)
  assert.equal(git('status', '--porcelain'), '')
})

test('#551 formatter parity, shadowing after truncation, approval, missing and unknown evidence', async t => {
  const { repoPath, add, commit, core, card, lib, install, read } = setup(t)
  for (let i = 1; i <= 20; i++) add('map-' + String(i).padStart(2, '0'))
  commit('feat(#7): twenty skills')
  install('map-20')
  install('pending', 'pending')
  install('rejected', 'rejected')
  writeFileSync(install('edited').path, body('edited') + 'changed')
  for (let i = 1; i <= 12; i++) install('global-' + i)
  const { teamSkills: [team], ledger } = await read()
  const local = listWorktreeSkills(repoPath).skills
  const expected = []
  const prompt = formatSkillIndex(local, undefined, dir => expected.push(dir))
  assert.equal(expected.length, 10)
  assert.deepEqual(team.index, {
    budget: 1600, chars: prompt.length, total: 20, listed: expected,
    omitted: local.slice(10).map(s => s.dir), reason: 'max_chars',
  })
  assert.deepEqual(ledger.index.local, team.index)
  assert.deepEqual((await core.dispatchRpc('get-diagnostics')).teamSkills[0].index, team.index)
  const indexed = []
  formatGlobalSkillIndex(lib.listGlobalSkills({ status: 'approved' }).filter(s => s.name !== 'map-20'), undefined, name => indexed.push(name))
  assert.deepEqual(ledger.index.global.listed, indexed)
  assert.equal(ledger.index.global.budget, 1200)
  assert.equal(ledger.index.global.total, 12)
  assert.ok(ledger.index.global.omitted.length > 0)
  const find = name => ledger.global.find(s => s.name === name)
  assert.deepEqual(find('map-20').shadowedBy, ['map-20'])
  assert.equal(find('edited').modifiedSinceApproval, true)
  assert.equal(find('edited').status, 'pending')
  assert.equal(find('rejected').status, 'rejected')
  assert.deepEqual(ledger.visible.filter(s => s.name === 'map-20').map(s => [s.source, s.indexed, s.shadows]), [['repository', false, true]])
  assert.equal(ledger.visible.some(s => ['pending', 'rejected', 'edited'].includes(s.name)), false)
  const evidence = ledger.evidence
  assert.equal(evidence.sampledAt, now)
  assert.deepEqual(evidence.eligible, { count: 32, total: 36, unknown: 0 })
  assert.deepEqual(evidence.indexed, { count: 10 + indexed.length, total: 32, unknown: 0 })
  for (const key of ['read', 'adopted', 'verified']) {
    assert.deepEqual(evidence[key], { count: null, total: 32, unknown: 32 })
    assert.deepEqual(team.evidence[key], { count: null, total: 20, unknown: 20 })
  }
  // A claim and a passing gate neither confirm a read nor prove adoption.
  core.db.updateTodo(card.id, { progress: 'Read and used map-20', testGate: { rc: 0 } })
  assert.deepEqual((await read(card.id)).ledger.evidence, evidence)
})

test('#551 malformed metadata keeps the prompt fallback, missing files and inaccessible cards stay distinct', async t => {
  const { add, commit, core, repoPath, root, card, install, read } = setup(t)
  add('broken', 'not frontmatter')
  mkdirSync(join(repoPath, '.agents', 'skills', 'absent'))
  writeFileSync(join(repoPath, '.agents', 'skills', 'absent', 'note.md'), 'no skill')
  commit('feat(#1): fixtures')
  install('broken')
  writeFileSync(install('invalid').path, 'bad')
  const { ledger, teamSkills: [team] } = await read()
  assert.equal(team.skills[0].parseFailed, true)
  assert.deepEqual(team.index.listed, ['broken'])
  assert.deepEqual(team.scan.missing, ['absent'])
  assert.deepEqual(ledger.global.find(s => s.name === 'broken').shadowedBy, ['broken'])
  assert.equal(ledger.global.find(s => s.name === 'invalid').parseFailed, true)
  const other = core.db.createProject({ name: 'different' })
  assert.equal((await read(core.db.createTodo({ title: 'outside', projectId: other.id }).id)).ledger, null)
  core.db.updateTodo(card.id, { worktreePath: join(root, 'missing') })
  const gone = (await read(card.id)).ledger
  assert.equal(gone.index, null)
  assert.equal(gone.evidence, null)
  assert.equal(gone.global[0].indexed, null)
  assert.ok(!existsSync(join(root, 'missing')))
})

test('#551 changing the selected card recomputes shadowing without borrowing the default branch or a prior snapshot', async t => {
  const { root, card, core, add, commit, install, read } = setup(t)
  add('repo-only', body('maps'))
  commit('feat(#4): maps')
  install('maps')
  const path = join(root, 'workspace')
  const dir = add('local', body('tools'), path)
  core.db.updateTodo(card.id, { worktreePath: path })
  const first = (await read(card.id)).ledger
  assert.deepEqual(first.visible.map(s => s.name), ['tools', 'maps'])
  assert.deepEqual(first.index.global.listed, ['maps'])
  writeFileSync(join(dir, 'SKILL.md'), body('maps'))
  const second = (await read(card.id)).ledger
  assert.deepEqual(second.visible.map(s => s.name), ['maps'])
  assert.deepEqual(second.global[0].shadowedBy, ['local'])
  assert.deepEqual((await read()).ledger.global[0].shadowedBy, ['repo-only'])
  assert.equal(second.visible[0].sha, '')
  assert.equal(second.visible[0].sourceCard, null)
})

test('#551 scan limits, a missing manifest and unsafe disk contents are not budget omissions', async t => {
  const { repoPath, add, commit, card, read } = setup(t)
  const folder = add('a')
  for (let i = 0; i < 200; i++) {
    const dir = join(repoPath, '.agents', 'skills', 'd-' + i)
    mkdirSync(dir)
    writeFileSync(join(dir, 'note'), 'missing')
  }
  commit('feat(#5): directory limit')
  const { teamSkills: [team], ledger } = await read()
  assert.equal(team.scan.unscanned, 1)
  assert.equal(team.scan.missing.length, 199)
  assert.deepEqual(ledger.index.local.listed, ['a'])
  assert.deepEqual(ledger.index.local.omitted, [])
  if (process.platform !== 'win32') {
    symlinkSync(repoPath, join(folder, 'external'))
    const live = (await read(card.id)).ledger
    assert.equal(live.localScan.unscanned, 1)
    assert.equal(live.visible[0].digest, null)
  }
})

test('#551 empty and global-only previews do not install anything or duplicate project samples', async t => {
  const { core, install, lib } = setup(t)
  const preview = async () => (await core.dispatchRpc('list-team-skills', { includeLedger: true })).ledger
  assert.deepEqual(skillIndexCoverage([]), { budget: 1600, chars: 0, total: 0, listed: [], omitted: [], reason: '' })
  const empty = await preview()
  assert.equal(empty.scope, 'global')
  assert.equal(empty.evidence.read.count, null)
  assert.equal(empty.evidence.eligible.total, 0)
  assert.equal(existsSync(lib.root), false)
  install('maps')
  const global = await preview()
  assert.equal(global.visible.length, 1)
  assert.equal(global.evidence.eligible.total, 1)
  assert.equal(global.evidence.read.unknown, 1)
})
