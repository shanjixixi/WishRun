// @tier unit @area board topics
// #481 清单守门：换版会丢掉只存在页面里的文字，所以每个有输入框的组件要么登记草稿（useHoldPage / onDirtyChange），
// 要么写进下面的名单并说明为什么不用登记。新加输入框的组件漏了登记，这里就红。
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const COMPONENTS = fileURLToPath(new URL('../frontend/src/components', import.meta.url))
const FIELD = /<(?:input|textarea)\b|contentEditable/
const HOLDS = /\buseHoldPage\(|\bonDirtyChange\b/

// A field that is on the screen for as long as its text exists is watched by watchEdits (lib/page-build.js).
const NOTHING_TO_HOLD = {
  'CardDeckMedia.jsx': 'the slider between two pictures',
  'CommandPalette.jsx': 'words to search for',
  'DiagnosticsView.jsx': 'words to search for',
  'DirectoryPickerModal.jsx': 'one path, on the screen until the dialog hands it to the form that asked',
  'KanbanBoard.jsx': 'words to search for',
  'LoginView.jsx': 'before the login no kernel is followed',
  'MemoryProposalReview.jsx': 'group checkboxes and fixed rejection reasons only, no draft text to restore after a new snapshot',
  'MemoryTidyRun.jsx': 'only checkboxes for preview suggestions, no draft text or changes before explicit confirmation',
  'MobileHome.jsx': 'words to search for',
  'ModelSelectModal.jsx': 'search or a custom ID, on screen until selection hands it to the agent form',
  'ProjectAvatarPicker.jsx': 'the picture belongs to the form around it',
  'RichContent.jsx': 'the ticks of a list in a message, read only',
  'SkillLedger.jsx': 'words to search for',
}

test('#481 每个有输入框的组件都登记了草稿，或说明了为什么不用', () => {
  const withFields = readdirSync(COMPONENTS, { recursive: true })
    .filter(name => name.endsWith('.jsx'))
    .map(name => ({ name, source: readFileSync(join(COMPONENTS, name), 'utf8') }))
    .filter(({ source }) => FIELD.test(source))
  const unheld = withFields.filter(({ source }) => !HOLDS.test(source)).map(({ name }) => name).sort()
  assert.ok(withFields.length > unheld.length, 'the scan finds the ones that hold')
  assert.deepEqual(unheld, Object.keys(NOTHING_TO_HOLD).sort(),
    'A text that is only in the state of a component is lost when the page loads a new frontend: hold it with useHoldPage, or say in NOTHING_TO_HOLD why there is nothing to lose')
})
