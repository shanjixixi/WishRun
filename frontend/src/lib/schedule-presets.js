import { t as translate } from './i18n/index.js'
// One-click cadence presets for the "新建定时规则" form (Beijing time, Asia/Shanghai wall clock).
// Each preset only fills frequency/hour/minute/weekday; the user can still adjust every field.

export const SCHEDULE_PRESETS = [
  { id: 'hourly', get label() { return translate('schedulePresets.onTheHour') }, frequency: 'hourly', hour: 0, minute: 0, weekday: 1 },
  { id: 'daily-0900', get label() { return translate('schedulePresets.daily0900') }, frequency: 'daily', hour: 9, minute: 0, weekday: 1 },
  { id: 'daily-1800', get label() { return translate('schedulePresets.daily1800') }, frequency: 'daily', hour: 18, minute: 0, weekday: 1 },
  { id: 'weekly-mon-0900', get label() { return translate('schedulePresets.mon0900') }, frequency: 'weekly', hour: 9, minute: 0, weekday: 1 },
  { id: 'weekly-fri-1700', get label() { return translate('schedulePresets.fri1700') }, frequency: 'weekly', hour: 17, minute: 0, weekday: 5 },
]

/** The preset id that matches the current form values, or '' when the form is custom. */
export function activePresetId({ frequency, hour, minute, weekday } = {}) {
  const h = Number(hour)
  const m = Number(minute)
  const w = Number(weekday)
  const hit = SCHEDULE_PRESETS.find(p => {
    if (p.frequency !== frequency || p.minute !== m) return false
    if (p.frequency === 'hourly') return true
    if (p.hour !== h) return false
    return p.frequency !== 'weekly' || p.weekday === w
  })
  return hit ? hit.id : ''
}
