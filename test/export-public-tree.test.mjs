// #72 scripts/export-public-tree.mjs: exclusion rules, README row drop, manifest, and the bidirectional verify.
// Everything runs in a throwaway git repo under the OS temp dir; the real repo is only read for the rule check.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { MANIFEST, buildExport, classify, dropExcludedRows, unlinkExcluded, verifyExport, writeExport } from '../scripts/export-public-tree.mjs'

const SCRIPT = join(dirname(dirname(fileURLToPath(import.meta.url))), 'scripts', 'export-public-tree.mjs')
const gitIn = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=dev@invalid', '-c', 'user.name=dev', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { encoding: 'utf8' })

function fixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), 'ic72-export-'))
  const repo = join(root, 'repo')
  const files = {
    '.gitignore': '*.log\n',
    'README.md': [
      '| 文档 | 用途 |', '| --- | --- |',
      '| [架构](docs/ARCHITECTURE.md) | 保留 |',
      '| [审计](docs/oss-pre-public-audit.md) | 去掉 |',
      '| [证据](evidence/k1/README.md) | 去掉 |',
      '| [混合](docs/ARCHITECTURE.md) · [证据](evidence/k1/README.md) | 保留 |',
      '', '见 [证据](evidence/k1/README.md)。', '',
    ].join('\n'),
    // #82: the English README goes through the same row drop.
    'README.en.md': [
      '| Document | Use |', '| --- | --- |',
      '| [Architecture](docs/ARCHITECTURE.md) | keep |',
      '| [Audit](docs/oss-pre-public-audit.md) | drop |',
      '', 'See [evidence](evidence/k1/README.md).', '',
    ].join('\n'),
    'docs/ARCHITECTURE.md': '# A\n\n[录屏](../evidence/k1/a.png)\n',
    'docs/oss-pre-public-audit.md': '# internal\n',
    'evidence/k1/README.md': '# k1\n',
    'acp-probe/acp-mcp-probe.mjs': '// probe\n',
    'acp-probe/out/summary.json': '{}\n',
    'src/x.mjs': 'export const x = 1\n',
    'run.log': 'tracked runtime artifact\n',
  }
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, p)), { recursive: true })
    writeFileSync(join(repo, p), c)
  }
  gitIn(root, 'init', '-q', repo)
  gitIn(repo, 'add', '-A')
  gitIn(repo, 'add', '-f', 'run.log')
  gitIn(repo, 'commit', '-q', '-m', 'fixture')
  return { root, repo }
}

test('#72 classify: default exclusions and first-match-wins; symlinks are refused', () => {
  const e = (path, mode = '100644') => ({ path, mode, type: 'blob', sha: '0'.repeat(40) })
  const { exported, excluded } = classify([
    e('evidence/a.json'), e('.local/x'), e('docs/oss-pre-public-audit.md'), e('docs/evidence-redaction-report.md'),
    e('docs/public-export.md'), e('acp-probe/p.mjs'), e('acp-probe/run/frames.jsonl'), e('docs/readme-fact-check.md'),
    e('docs/archive/04-oss-alignment.md'), e('test/fixtures/recorded/a.jsonl'), e('scripts/x.sh', '100755'),
  ])
  assert.deepEqual(exported.map(x => x.path), [
    'acp-probe/p.mjs', 'docs/readme-fact-check.md', 'docs/archive/04-oss-alignment.md', 'test/fixtures/recorded/a.jsonl', 'scripts/x.sh',
  ])
  assert.equal(excluded.get('evidence').paths.length, 1)
  assert.equal(excluded.get('internal-audit').paths.length, 3)
  assert.deepEqual(excluded.get('acp-probe-captures').paths, ['acp-probe/run/frames.jsonl'])
  assert.throws(() => classify([e('link', '120000')]), /symlink/)
})

test('#72 dropExcludedRows: only rows whose every local link is excluded are dropped', () => {
  const isEx = t => t.startsWith('evidence/') || t === 'docs/x.md'
  const text = '| a | [x](docs/x.md) |\n| b | [y](docs/y.md) · [x](docs/x.md) |\n| c | [e](evidence/a) |\n| d | [w](https://e.invalid/evidence/a) |\n[x](docs/x.md)\n'
  const { text: out, dropped } = dropExcludedRows('README.md', text, isEx)
  assert.deepEqual(dropped, [1, 3])
  assert.equal(out, '| b | [y](docs/y.md) · [x](docs/x.md) |\n| d | [w](https://e.invalid/evidence/a) |\n[x](docs/x.md)\n')
})

test('#72 export → git init/commit → verify both directions; tampering is reported', () => {
  const { root, repo } = fixtureRepo()
  try {
    const target = join(root, 'out')
    const result = buildExport(repo)
    writeExport(target, result)
    const m = result.manifest
    assert.equal(m.counts.sourceBlobs, 10)
    assert.equal(m.counts.exportedBlobs, 6)
    assert.equal(m.counts.excludedBlobs, 4)
    assert.deepEqual(m.excluded.gitignored.paths, ['run.log'])
    assert.equal(m.excluded.evidence.paths, undefined, 'evidence paths are counted, not listed')
    assert.deepEqual(m.transforms.map(t => [t.path, t.rules, t.droppedLines, t.unlinked]), [
      ['README.en.md', ['drop-table-rows-linking-excluded', 'unlink-excluded-targets'], [4], 1],
      ['README.md', ['drop-table-rows-linking-excluded', 'unlink-excluded-targets'], [4, 5], 2],
      ['docs/ARCHITECTURE.md', ['unlink-excluded-targets'], undefined, 1],
    ])
    assert.deepEqual(m.danglingLinks, { total: 0, byFile: {} })
    const readme = readFileSync(join(target, 'README.md'), 'utf8')
    assert.ok(readme.includes('| [混合](docs/ARCHITECTURE.md) · 证据 | 保留 |'), readme)
    assert.ok(readme.includes('见 证据。'), readme)
    const readmeEn = readFileSync(join(target, 'README.en.md'), 'utf8')
    assert.ok(!readmeEn.includes('oss-pre-public-audit'), readmeEn)
    assert.ok(readmeEn.includes('| [Architecture](docs/ARCHITECTURE.md) | keep |') && readmeEn.includes('See evidence.'), readmeEn)
    assert.equal(readFileSync(join(target, 'docs/ARCHITECTURE.md'), 'utf8'), '# A\n\n录屏\n')
    for (const p of ['evidence', 'run.log', 'docs/oss-pre-public-audit.md', 'acp-probe/out']) assert.ok(!existsSync(join(target, p)), p)
    const manifestText = readFileSync(join(target, MANIFEST), 'utf8')
    assert.ok(!manifestText.includes(root), 'manifest carries no absolute path')

    // Re-export of the same commit is byte-identical (no timestamps, no paths).
    const again = join(root, 'again')
    writeExport(again, buildExport(repo))
    assert.equal(readFileSync(join(again, MANIFEST), 'utf8'), manifestText)

    gitIn(target, 'init', '-q')
    gitIn(target, 'add', '-A')
    gitIn(target, 'commit', '-q', '-m', 'baseline')
    assert.deepEqual(verifyExport(target, repo).problems, [])
    assert.equal(verifyExport(target, repo).committedBlobs, 7)

    writeFileSync(join(target, 'src/x.mjs'), 'export const x = 2\n')
    writeFileSync(join(target, 'stray.txt'), 'not exported\n')
    gitIn(target, 'add', '-A')
    gitIn(target, 'commit', '-q', '-m', 'tamper')
    const { problems } = verifyExport(target, repo)
    assert.ok(problems.includes('differs: src/x.mjs'), problems.join('\n'))
    assert.ok(problems.includes('not in manifest: stray.txt'), problems.join('\n'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#72 unlinkExcluded keeps external, anchor-only and retained links', () => {
  const isEx = t => t.startsWith('evidence/')
  const src = '[a](../evidence/x.md) [b](https://e.invalid/evidence/x) [c](#evidence) [d](ok.md#evidence) ![e](../evidence/p.png "t")'
  assert.deepEqual(unlinkExcluded('docs/f.md', src, isEx), { text: 'a [b](https://e.invalid/evidence/x) [c](#evidence) [d](ok.md#evidence) e', unlinked: 2 })
})

test('#72 CLI refuses a target inside the repo or a non-empty target (exit 2)', () => {
  const { root, repo } = fixtureRepo()
  try {
    const run = (...args) => {
      try {
        execFileSync(process.execPath, [SCRIPT, ...args, '--repo', repo], { encoding: 'utf8', stdio: 'pipe' })
        return 0
      } catch (e) {
        return e.status
      }
    }
    assert.equal(run(join(repo, 'inside')), 2)
    assert.equal(run(join(repo, 'missing', 'deeper')), 2)
    mkdirSync(join(root, 'busy'))
    writeFileSync(join(root, 'busy', 'f'), 'x')
    assert.equal(run(join(root, 'busy')), 2)
    assert.equal(run(join(root, 'fresh')), 0)
    assert.ok(existsSync(join(root, 'fresh', MANIFEST)))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
