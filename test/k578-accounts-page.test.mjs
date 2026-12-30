// @tier unit @area shell settings
// #578 The page's side of several accounts: noticing that someone else signed in, the settings each person gets, and
// the form that adds an account.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ACCOUNT_STORAGE_KEY, accountSwitched, isForeignSnapshot, isMember } from '../frontend/src/lib/account.js'
import { localDayKey } from '../frontend/src/lib/achievements.js'
import { buildAccountPatch } from '../frontend/src/lib/auth-settings.js'
import { normalizeSettingsTab, settingsTabLabel, settingsTabs } from '../frontend/src/lib/settings-view.js'

function memoryStorage() {
  const data = new Map()
  return { data, getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) }
}
const admin = { enabled: true, authenticated: true, username: 'wu' }
const lin = { ...admin, username: 'Lin', accountId: 'acct-1' }

test('#578 the page starts over exactly when someone else signs in', t => {
  t.after(() => accountSwitched(admin, memoryStorage()))
  const storage = memoryStorage()
  const steps = [
    [admin, false], // the only person so far
    [lin, true], [lin, false], [{ ...lin, username: 'Lin Mei' }, false],
    [{ enabled: true, authenticated: false }, false], // signed out: the next sign-in decides
    [lin, false], [{ ...lin, accountId: 'acct-2' }, true], [admin, true], [admin, false],
  ]
  for (const [auth, expected] of steps) assert.equal(accountSwitched(auth, storage), expected, JSON.stringify(auth))
  assert.equal(storage.data.has(ACCOUNT_STORAGE_KEY), false, 'nothing is left behind for one person')

  const closed = { getItem() { throw new Error('blocked') } }
  assert.equal(accountSwitched(lin, closed), false, 'no storage: never a reload loop')
  assert.equal(isMember(lin), true)
  assert.deepEqual([isMember(admin), isMember(null)], [false, false])
})

test('#578 a snapshot of someone else is recognised; one without an account is from a workbench with one person', () => {
  assert.deepEqual([
    isForeignSnapshot({}), isForeignSnapshot(null, 'acct-1'), isForeignSnapshot({ accountId: '' }, undefined), isForeignSnapshot({ accountId: 'acct-1' }, 'acct-1'),
  ], [false, false, false, false])
  assert.deepEqual([isForeignSnapshot({ accountId: 'acct-1' }), isForeignSnapshot({ accountId: '' }, 'acct-1')], [true, true])
})

test('#578 each account counts its own achievements of the day', t => {
  const storage = memoryStorage()
  t.after(() => accountSwitched(admin, storage))
  const day = new Date('2026-12-30T04:00:00Z')
  const plain = localDayKey(day)
  assert.match(plain, /^\d{4}-\d\d-\d\d$/)
  accountSwitched(lin, storage)
  assert.equal(localDayKey(day), `${plain}@acct-1`)
  accountSwitched(admin, storage)
  assert.equal(localDayKey(day), plain)
})

test('#578 someone who is not the administrator has three settings tabs; every other address leads to the first', () => {
  assert.deepEqual(settingsTabs(true).map(tab => tab.id), ['general', 'projects', 'security'])
  assert.ok(settingsTabs(false).length > 3)
  for (const { id } of settingsTabs(false)) {
    assert.equal(normalizeSettingsTab(id), id)
    assert.equal(normalizeSettingsTab(id, true), ['general', 'projects', 'security'].includes(id) ? id : 'general')
  }
  assert.equal(normalizeSettingsTab('diagnostics', true), 'general')
  assert.equal(settingsTabLabel('security', true), '我的账号')
  assert.equal(settingsTabLabel('security'), '安全与数据')
})

test('#578 the account form asks for a name and a password twice; an edit sends only what changed', () => {
  const filled = { username: ' Lin ', newPassword: 'long-enough-1', confirmPassword: 'long-enough-1' }
  assert.deepEqual(buildAccountPatch(filled), { patch: { username: 'Lin', password: 'long-enough-1' } })
  for (const draft of [{}, { username: 'Lin' }, { ...filled, username: '' }, { ...filled, confirmPassword: 'other' }, { ...filled, newPassword: 'short', confirmPassword: 'short' }]) {
    const { patch, error } = buildAccountPatch(draft)
    assert.ok(error && !patch, JSON.stringify(draft))
  }
  const account = { id: 'acct-1', username: 'Lin' }
  assert.deepEqual(buildAccountPatch({ username: 'Lin Mei' }, account).patch, { username: 'Lin Mei', password: undefined })
  assert.deepEqual(buildAccountPatch({ ...filled, username: 'Lin' }, account).patch, { username: undefined, password: 'long-enough-1' })
})
