// Archiving a topic by hand while enabled schedules still point at it: which ones, and what the confirm dialog says.
// Pure functions without JSX or DOM so `node --test` can import them directly.
//
// The wording follows what the kernel does; keep both in step:
//   - topic schedules: the next scheduler tick switches them off, whenever they are due, and restoring the topic does
//     not switch them on again (schedule-engine sweepTopicTargets);
//   - card schedules: they keep firing, but an archived topic is never woken with the result (wakeManagingTopic).
// Schedules that are already off change nothing here, the same rule the kernel's own auto-archive goes by.
import { t as translate } from './i18n/index.js'
import { formatScheduleCompact, isCardSchedule, isScheduleEnabled, scheduleNextRunMs, scheduleNoteHeadline, scheduleNoteText, sortScheduledEntries } from './board-scheduled.js'

/** Schedules the dialog names one by one; the rest is a count. */
export const ARCHIVE_SCHEDULES_SHOWN = 3
const NAME_MAX = 60

const listOf = value => (Array.isArray(value) ? value.filter(Boolean) : [])
const soonestFirst = rules => sortScheduledEntries(rules.map(s => ({ s, nextRunAt: scheduleNextRunMs(s) }))).map(entry => entry.s)

/** Enabled schedules that archiving the topic affects, the next one due first: on the topic itself and on its cards. */
export function topicArchiveSchedules(topicId, schedules, todos) {
  if (!topicId) return { topic: [], card: [] }
  const enabled = listOf(schedules).filter(isScheduleEnabled)
  // Kernels that do not send targetTopicId leave it to the cards in the snapshot. '' is a card without a topic.
  const topicOfCard = s => s.targetTopicId ?? listOf(todos).find(todo => todo.id === s.todoId)?.topicId
  return {
    topic: soonestFirst(enabled.filter(s => !isCardSchedule(s) && s.topicId === topicId)),
    card: soonestFirst(enabled.filter(s => isCardSchedule(s) && topicOfCard(s) === topicId)),
  }
}

function scheduleLine(s, todos) {
  const note = scheduleNoteHeadline(s.note, NAME_MAX)
  if (!isCardSchedule(s)) return [translate('topicArchive.topicSchedule'), formatScheduleCompact(s), note]
  const todo = listOf(todos).find(x => x.id === s.todoId)
  const card = s.targetName || (todo ? `#${todo.number} ${todo.title}` : '')
  return [translate('topicArchive.cardSchedule'), formatScheduleCompact(s), scheduleNoteText(card, NAME_MAX) || note]
}

/**
 * What to ask before archiving `topic`, or null when there is nothing to ask: no enabled schedule is affected, or the
 * topic is archived already and can only be restored. `lines` go under the message.
 */
export function topicArchiveConfirm(topic, schedules, todos) {
  if (topic?.archived) return null
  const hit = topicArchiveSchedules(topic?.id, schedules, todos)
  const all = [...hit.topic, ...hit.card]
  const count = all.length
  if (!count) return null
  const title = String(topic.title || '').trim() || topic.id
  const lines = all.slice(0, ARCHIVE_SCHEDULES_SHOWN).map(s => scheduleLine(s, todos).filter(Boolean).join(' · '))
  if (count > lines.length) lines.push(translate('topicArchive.more', { count }))
  return {
    title: translate('topicArchive.title'),
    message: !hit.card.length ? translate('topicArchive.topicOnly', { title, count })
      : !hit.topic.length ? translate('topicArchive.cardOnly', { title, count })
        : translate('topicArchive.both', { title, count, topicCount: hit.topic.length, cardCount: hit.card.length }),
    lines,
    confirmLabel: translate('topicArchive.archiveAnyway'),
    tone: 'primary', // it can be undone: restoring is one click away
    testId: 'confirm-archive-topic-schedules',
  }
}
