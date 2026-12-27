// What the command palette may show for the words typed right now (#469).

const HIT_LISTS = ['todos', 'topics', 'documents', 'memories', 'code']

/**
 * `answer` is `{ q, projectId, data }` of the last search that worked, or null. It counts only for the words and the project
 * it was asked for, and only while no other search is due: the next one starts a moment after the last key.
 * `results` is that answer or null, `searching` and `empty` say which hint takes its place. A failure has its own block.
 */
export function paletteSearchView({ answer, query, projectId = '', loading = false, error = '' }) {
  const q = query.trim()
  const results = q && !loading && answer?.q === q && answer.projectId === projectId ? answer.data : null
  const asked = Boolean(q && !error)
  return {
    results,
    searching: asked && !results,
    empty: asked && Boolean(results) && !HIT_LISTS.some(list => results[list]?.length > 0),
  }
}
