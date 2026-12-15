import { t, tZh } from './i18n/index.js'
import { WEEK_BUCKET_RE } from './i18n/zh.js'

const days = ['schedules.sun', 'schedules.mon', 'schedules.tue', 'schedules.wed',
  'schedules.thu', 'schedules.fri', 'schedules.sat']

export const weekdays = () => days.map(key => t(key))

export function usageWeekday(value) {
  const key = days.find(id => tZh(id) === value)
  return key ? t(key) : value
}

export function usageBucketLabel(value) {
  const week = WEEK_BUCKET_RE.exec(value)
  return week ? t('usage.weekBucket', { date: week[1] }) : value
}
