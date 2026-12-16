import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { test } from 'node:test'

const site = new URL('../site/', import.meta.url)
const read = path => readFileSync(new URL(path, site), 'utf8')
const html = read('index.html')
const body = html.slice(html.indexOf('<body')).replace(/<[^>]*>/g, '')
const repo = 'https://github.com/wuyangfan234/WishRun'
const origin = 'https://wishrun.wuyangfan.cn/'

test('官网正文保留品牌、交付条件、功能全景和本机启动步骤', () => {
  for (const text of [
    'WishRun', '念起，即行。', 'Wish it. Run it.', '一个人的 AI 工程团队',
    '总管拆卡', '主程', '提交 SHA', 'autoMergeAfterReview', '待我拍板', 'ask_user',
    '四泳道看板', '任务卡', '依赖与并发', '隔离 Git worktree', '确定性测试门禁', '跨引擎独立审查',
    '自动合入', '多引擎', 'hermes-acp', 'Agent 团队与模型', '话题与总管', '共享知识库',
    '外部通知', '定时调度', '额度监控与诊断', '可选登录与安全边界', '演示数据为虚构',
    'Node.js ≥ 22.13', 'npm ci --prefix frontend', 'npm start', 'http://127.0.0.1:47100',
    '引擎体检', '建项目', '配模型', '完成', 'Apache-2.0',
  ]) assert.ok(body.includes(text), '官网缺少 ' + text)
  assert.ok(html.includes('href="' + repo + '"'))
  assert.ok(html.includes(repo + '/blob/main/docs/ARCHITECTURE.md'))
  assert.doesNotMatch(body, /自动安装引擎|内置模型|Docker/i)
})

test('官网分享信息指向站内真实看板，三张产品图沿用 README 的压缩原图', () => {
  const title = 'WishRun — 念起，即行。Wish it. Run it.'
  assert.ok(html.includes('<title>' + title + '</title>'))
  assert.ok(html.includes('property="og:title" content="' + title + '"'))
  assert.match(html, /name="description" content="[^"]+"/)
  assert.match(html, /property="og:description" content="[^"]+"/)
  assert.ok(html.includes('property="og:image" content="' + origin + 'assets/board-light.png"'))
  for (const file of ['board-light.png', 'card-detail.png', 'card-diff.png']) {
    assert.ok(html.includes('src="assets/' + file + '"'))
    const image = readFileSync(new URL('assets/' + file, site))
    assert.ok(image.length <= 400 * 1024, file)
    assert.ok(image.equals(readFileSync(new URL('../docs/assets/readme/' + file, site))), file)
  }
})

test('官网锚点可达，浏览器所需资源都能从 site/ 本地读取', () => {
  const check = path => {
    const url = new URL(path, site)
    assert.ok(url.href.startsWith(site.href) && statSync(url).isFile(), path)
  }
  assert.ok(html.includes('href="styles.css"'))
  assert.ok(html.includes('src="assets/logo.svg"'))
  for (const [, tag, attr, path] of html.matchAll(/<(\w+)\b[^>]*?\b(src|href)=["']([^"']+)["']/gi)) {
    if (tag === 'a' && path.startsWith('#')) assert.ok(html.includes('id="' + path.slice(1) + '"'), path)
    else if (tag === 'a' && (path === repo || path.startsWith(repo + '/'))) continue
    else if (tag === 'link' && attr === 'href' && path === origin) continue
    else check(path)
  }
  const css = read('styles.css')
  assert.doesNotMatch(css, /@import/i)
  for (const [, path] of css.matchAll(/url\(\s*["']?([^"')\s]+)/gi)) check(path)
})

test('官网文本不含私密路径、邮箱、密钥前缀或内网地址', () => {
  const privateIp = /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|169\.254|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b/
  for (const file of readdirSync(site, { recursive: true })) {
    if (!/\.(?:html|js|css|svg)$/.test(file)) continue
    const text = read(file)
    assert.ok(!/evidence\/|\/(?:Users|home)\/|sk-|SendKey|[\w.+-]+@[\w.-]+\.[a-z]+/i.test(text), file)
    assert.ok(!privateIp.test(text), file)
  }
})
