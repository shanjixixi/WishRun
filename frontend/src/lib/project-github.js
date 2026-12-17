// GitHub badge next to project names.
// Pure helper (no React) so it can be unit-tested with node --test.
// Accepts only a bare `owner/repo` slug (optional trailing `.git` is stripped); anything else —
// empty, URLs/protocols, whitespace inside, extra path segments, special characters, `javascript:`,
// and the `local/*` placeholder — yields null. The link is always rebuilt as https://github.com/<owner>/<repo>,
// so the stored value can never inject its own URL. The tooltip / aria-label says what a click does.
import { t as translate } from './i18n/index.js'

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/

export function parseGithubSlug(value) {
  if (typeof value !== 'string') return null
  let s = value.trim()
  if (!s) return null
  s = s.replace(/\.git$/i, '')
  const parts = s.split('/')
  if (parts.length !== 2) return null
  const [owner, repo] = parts
  if (!OWNER_RE.test(owner) || !REPO_RE.test(repo)) return null
  if (repo === '.' || repo === '..') return null
  if (owner.toLowerCase() === 'local') return null
  return { owner, repo, slug: `${owner}/${repo}` }
}

export function projectGithubMeta(project) {
  const parsed = parseGithubSlug(project?.githubRepo)
  if (!parsed) return null
  return {
    slug: parsed.slug,
    url: `https://github.com/${parsed.owner}/${parsed.repo}`,
    title: translate('projectGithub.openRepo', { slug: parsed.slug }),
  }
}
