/**
 * R16 03：正文工具栏「存为 Markdown」的 DOM 层验收。
 *
 * 为什么必须走真实 React + jsdom + bundle：本票的承诺一半是接线 —— 按钮在工具栏里、
 * 点击只作用于当前条目、保存期间禁用、成功 / 失败都进统一通知队列。假 React 夹具
 * 既没有真实事件冒泡，也测不到 `disabled` 的瞬时状态。
 *
 * 装配复用 tests/helpers/translate-harness.mjs；rpc 桩里的 exportArticle 分支由 mount 注入，
 * 默认回固定 `{ path, bytes }`，失败用 `{ error: { code, message } }` 抛 bundle 里的 RpcError。
 */
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { cleanupAll, itemOf, mount, openArticle, skip } from './helpers/translate-harness.mjs'
import { resolveReaderKey } from '../lib/keys.js'

afterEach(cleanupAll)

/** 本地 23:30 的样本：localDayOf 必须回 12 月 9 日，UTC 切片会在部分时区漂到 10 日 / 8 日。 */
const LOCAL_NIGHT = new Date(2026, 11, 9, 23, 30)
const LOCAL_DAY = '2026-12-09'
/** 宿主回包的完整绝对路径：成功通知要原样展示，不许缩写成 `~`。 */
const EXPORT_PATH = '/home/reader/.rss-reader/2026-12-09-跨零点文章-0123abcd.md'

function exportButtonOf(h) {
  return [...h.$$('.dsh-rss-article-nav .dsh-rss-actions button')]
    .find((button) => button.textContent?.trim() === '存为 Markdown') ?? null
}

function noticeMessagesOf(h, level) {
  return h.$$('[data-rss-notice-level="' + level + '"] [data-rss-notice-message]')
    .map((node) => node.textContent)
}

async function mountArticle({ item = itemOf('a', { publishedAt: LOCAL_NIGHT.toISOString() }), exportArticle } = {}) {
  const h = await mount({ items: [item], exportArticle })
  await openArticle(h, item.id)
  return h
}

test('正文工具栏的「存为 Markdown」是 type=button，且不新增键盘快捷键', skip, async () => {
  const h = await mountArticle()
  const button = exportButtonOf(h)
  assert.ok(button !== null, '正文工具栏 .dsh-rss-actions 里应有「存为 Markdown」按钮')
  assert.equal(button.getAttribute('type'), 'button')
  assert.equal(button.disabled, false, '空闲时按钮应可点')

  // 本票不加键盘快捷键：按最像 export 的 e 不应触发任何导出请求。
  assert.equal(resolveReaderKey('e'), 'none', 'e 不得被改派成新的阅读器动作')
  h.press('e')
  await h.settle()
  assert.equal(h.calls('exportArticle').length, 0, '按 e 不应发 exportArticle 请求')
})

test('点击导出：只发一次 exportArticle，payload.day 是条目本地日，成功通知给完整绝对路径', skip, async () => {
  const h = await mountArticle({ exportArticle: { path: EXPORT_PATH, bytes: 1234 } })
  const button = exportButtonOf(h)
  button.click()
  await h.waitFor(() => h.calls('exportArticle').length === 1, { label: 'exportArticle 请求' })
  await h.settle()

  const [call] = h.calls('exportArticle')
  assert.deepEqual(call.payload, { itemId: 'a', day: LOCAL_DAY }, 'day 必须按读者本地日算（不是 UTC 日）')
  assert.deepEqual(noticeMessagesOf(h, 'success'), ['已存为 ' + EXPORT_PATH], '成功通知显示宿主回包的完整路径')
  assert.ok(EXPORT_PATH.startsWith('/') && !EXPORT_PATH.includes('~'), '前置条件：宿主回的是完整绝对路径，不缩写 ~')
})

test('导出只作用于当前打开的条目：列表选中换到 b 后仍导出 article.itemId 的 a', skip, async () => {
  const a = itemOf('a', { publishedAt: LOCAL_NIGHT.toISOString() })
  const b = itemOf('b', { publishedAt: LOCAL_NIGHT.toISOString() })
  const h = await mount({ items: [a, b], exportArticle: { path: EXPORT_PATH, bytes: 1234 } })
  await openArticle(h, 'a')
  h.store.select('b')
  await h.settle()
  exportButtonOf(h).click()
  await h.waitFor(() => h.calls('exportArticle').length === 1, { label: 'exportArticle 请求' })
  assert.equal(h.calls('exportArticle')[0].payload.itemId, 'a', '必须导出正文页真正打开的那篇，不是 selectedId')
})

test('publishedAt 缺失时 day 回落到条目 fetchedAt 的本地日', skip, async () => {
  const h = await mountArticle({
    item: itemOf('a', { publishedAt: undefined, fetchedAt: new Date(2026, 11, 9, 0, 30).toISOString() }),
  })
  exportButtonOf(h).click()
  await h.waitFor(() => h.calls('exportArticle').length === 1, { label: 'exportArticle 请求' })
  assert.equal(h.calls('exportArticle')[0].payload.day, LOCAL_DAY, '没有发布时间时取条目 fetchedAt 的本地日')
})

test('保存期间按钮禁用：连点只发一次请求', skip, async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const h = await mountArticle({
    exportArticle: async () => {
      await gate
      return { path: EXPORT_PATH, bytes: 1234 }
    },
  })
  const button = exportButtonOf(h)
  button.click()
  button.click()
  await h.waitFor(() => h.calls('exportArticle').length === 1, { label: '首次导出请求' })
  await h.settle()
  assert.equal(button.disabled, true, '保存期间按钮必须 disabled')
  assert.equal(h.calls('exportArticle').length, 1, '连点只发一次请求')
  release()
  await h.waitFor(() => button.disabled === false, { label: '导出完成后按钮恢复可点' })
  assert.equal(h.calls('exportArticle').length, 1, '完成后也不补发第二次')
})

test('失败通知原样显示宿主文案：no-article 与 write-failed（带 errno 原文，不拼 code: 前缀）', skip, async () => {
  const failures = [
    { code: 'no-article', message: '这篇没有可导出的正文（正文还没抓到）' },
    { code: 'write-failed', message: "导出失败：EACCES: permission denied, open '/home/reader/.rss-reader/x.md'" },
  ]
  let index = 0
  const h = await mountArticle({
    exportArticle: async () => ({ error: failures[Math.min(index++, failures.length - 1)] }),
  })
  const button = exportButtonOf(h)
  button.click()
  await h.waitFor(() => noticeMessagesOf(h, 'error').length === 1, { label: '第一条失败通知' })
  await h.settle()
  button.click()
  await h.waitFor(() => noticeMessagesOf(h, 'error').length === 2, { label: '第二条失败通知' })
  await h.settle()

  const messages = noticeMessagesOf(h, 'error')
  assert.deepEqual(messages, failures.map((failure) => failure.message), '客户端原样展示宿主文案，不自造分类')
  assert.ok(messages[1].includes('EACCES: permission denied'), '目录不可写的 errno 原文必须保留')
  assert.ok(messages.every((message) => !message.startsWith('write-failed:') && !message.startsWith('no-article:')),
    '不得再把 code 拼成前缀')
  assert.deepEqual(noticeMessagesOf(h, 'success'), [], '失败不得发成功通知')
})

test('导出成功不改用户状态：readAt / starred 与导出前一致', skip, async () => {
  const h = await mountArticle({
    item: itemOf('a', { publishedAt: LOCAL_NIGHT.toISOString(), starred: true }),
    exportArticle: { path: EXPORT_PATH, bytes: 1234 },
  })
  await h.waitFor(() => h.store.get().items.find((entry) => entry.id === 'a')?.readAt !== undefined,
    { label: '打开正文后条目已标读' })
  const before = h.store.get().items.find((entry) => entry.id === 'a')
  const markReadCalls = h.calls('markRead').length
  const toggleStarCalls = h.calls('toggleStar').length

  exportButtonOf(h).click()
  await h.waitFor(() => noticeMessagesOf(h, 'success').length === 1, { label: '导出成功通知' })
  await h.settle()

  const after = h.store.get().items.find((entry) => entry.id === 'a')
  assert.equal(after.readAt, before.readAt, '导出不得改读态')
  assert.equal(after.starred, true, '导出不得改星标')
  assert.equal(h.calls('markRead').length, markReadCalls, '导出不得顺手标读')
  assert.equal(h.calls('toggleStar').length, toggleStarCalls, '导出不得顺手写星标')
  assert.deepEqual(h.store.get().items.map((entry) => entry.id), ['a'], '条目集合不变')
})
