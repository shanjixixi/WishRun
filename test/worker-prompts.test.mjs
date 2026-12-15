import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildWorkerPrompt, buildFollowUpPrompt, buildReviewPrompt } from '../src/core/prompts.mjs'

const todo = { id: 'td-example', number: 1, title: '调整路径', kind: 'code' }

for (const [role, build] of [
  ['主程', buildWorkerPrompt],
  ['方案', input => buildWorkerPrompt({ ...input, withPlan: true })],
  ['返工', buildFollowUpPrompt],
  ['审查', buildReviewPrompt],
]) {
  test(`${role}提示词要求用本卡 ask_user 拍板并结束本轮等待答复`, () => {
    const prompt = build({ todo })
    assert.match(prompt, /总管或用户拍板.*业务取舍.*规格歧义.*跨车道.*额外文件授权.*人工确认/)
    assert.match(prompt, /必须调用 infinite-code MCP 工具 `ask_user`.*本卡 `todo_id`.*td-example.*`title`.*`why`.*`recommendation`.*`options`/)
    assert.match(prompt, /提问后结束本轮.*等待答复/)
    assert.match(prompt, /不得只在对话里用文字提问等待.*不得一边提问一边自行假设继续/)
    assert.doesNotMatch(prompt, /若遇到必须由总管或用户拍板的业务分叉|待决问题|工具不可用时/)
  })
}

test('审查提示词仍要求在末尾独占一行给出裁决', () => {
  const prompt = buildReviewPrompt({ todo })
  assert.match(prompt, /2\. 在回复末尾必须独占一行给出结构化裁决：\n   - 审查通过：`VERDICT: APPROVED`\n   - 需要返工：`VERDICT: CHANGES_REQUESTED`/)
})
