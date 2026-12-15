import { relative } from 'node:path'
import { gitExec } from '../../src/core/git-engine.mjs'

// Git for Windows prints forward slashes. Match the complete path field, even
// after the directory has disappeared (a stale registration must still fail).
export function listsWorktree(porcelain, target, relativePath = relative) {
  return porcelain.split('\0').some(field =>
    field.startsWith('worktree ') && relativePath(target, field.slice('worktree '.length)) === '')
}

export async function isWorktreeRegistered(repoDir, target) {
  const { stdout } = await gitExec(['worktree', 'list', '--porcelain', '-z'], { cwd: repoDir })
  return listsWorktree(stdout, target)
}
