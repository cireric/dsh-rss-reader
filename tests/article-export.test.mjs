/**
 * 导出服务（票 02）：文件名纯函数 + 导出编排。
 *
 * 测试形状照 spec 的三处 seam：
 *  1. 文件名：同一输入幂等、两个 id 同标题不撞、清洗样本逐条钉住；
 *  2. 导出服务：真实的 `createMemoryStore` + 注入的 `load` / `writeFile` —— store 用内存实现
 *     而不是假对象，否则「不改用户状态」在本层不可观测；
 *  3. 写盘：用真实的 `writeExportFile` 造权限失败，验证目标文件不被破坏、临时文件不残留。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore } from '../lib/memory-store.js'
import {
  exportArticle, exportFileName, resolveExportDir, writeExportFile,
} from '../lib/article-export.js'

const DAY = '2026-12-09'
const ITEM_ID = 'abcdef0123456789abcdef0123456789'
const SAVED_AT = '2026-12-09T12:00:00.000Z'

const itemRecord = (overrides = {}) => ({
  feedId: 'feed-1',
  title: '导出标题',
  link: 'https://ex.test/a',
  fetchedAt: '2026-12-09T01:00:00.000Z',
  starred: false,
  ...overrides,
})

const cachedArticle = (blocks) => ({
  fetchedAt: '2026-12-09T01:00:00.000Z',
  revision: 1,
  title: '导出标题',
  blocks,
  frameable: true,
})

const serviceDeps = (store, load, writeFile, dir = '/tmp/never-used') => ({
  store, load, writeFile, dir, savedAt: SAVED_AT,
})

test('文件名：同一输入两次同结果，且日期/标题/短 id 的顺序固定', () => {
  const first = exportFileName('导出标题', DAY, ITEM_ID)
  const second = exportFileName('导出标题', DAY, ITEM_ID)
  assert.equal(first, second)
  assert.equal(first, '2026-12-09-导出标题-abcdef01.md')
})

test('文件名：两个不同 id 的同标题得到两个不同路径', () => {
  const other = 'ffffffffffffffffffffffffffffffff'
  assert.notEqual(exportFileName('同名文章', DAY, ITEM_ID), exportFileName('同名文章', DAY, other))
})

test('文件名清洗：中文标点保留、路径分隔符与跨平台非法字符去掉、空白折叠', () => {
  assert.equal(
    exportFileName('中文，标题：测试！', DAY, ITEM_ID),
    '2026-12-09-中文，标题：测试！-abcdef01.md',
  )
  assert.equal(
    exportFileName('报告/总结\\第一版: 终稿?', DAY, ITEM_ID),
    '2026-12-09-报告总结第一版-终稿-abcdef01.md',
  )
  assert.equal(exportFileName('a  b', DAY, ITEM_ID), '2026-12-09-a-b-abcdef01.md')
  assert.equal(exportFileName('a - b', DAY, ITEM_ID), '2026-12-09-a-b-abcdef01.md')
})

test('文件名清洗：按码点截断 40，不切坏代理对', () => {
  const long = exportFileName('长'.repeat(50), DAY, ITEM_ID)
  assert.ok(long.startsWith('2026-12-09-' + '长'.repeat(40) + '-'))
  assert.ok(!long.includes('长'.repeat(41)))

  const emoji = exportFileName('a'.repeat(39) + '😀' + '尾部', DAY, ITEM_ID)
  assert.equal(emoji, '2026-12-09-' + 'a'.repeat(39) + '😀-abcdef01.md')
})

test('文件名清洗：结尾点去掉、全非法字符与空标题回落 article', () => {
  assert.equal(exportFileName('标题.', DAY, ITEM_ID), '2026-12-09-标题-abcdef01.md')
  assert.equal(exportFileName('///***???', DAY, ITEM_ID), '2026-12-09-article-abcdef01.md')
  assert.equal(exportFileName('', DAY, ITEM_ID), '2026-12-09-article-abcdef01.md')
})

test('resolveExportDir：空白回默认、~ 展开、其余原样返回（不判绝对性）', () => {
  assert.equal(resolveExportDir(''), join(homedir(), '.rss-reader'))
  assert.equal(resolveExportDir('   '), join(homedir(), '.rss-reader'))
  assert.equal(resolveExportDir('~'), homedir())
  assert.equal(resolveExportDir('~/notes'), join(homedir(), 'notes'))
  assert.equal(resolveExportDir('/tmp/notes'), '/tmp/notes')
  assert.equal(resolveExportDir('relative/dir'), 'relative/dir')
})

test('导出：无正文的三种原因都回 no-article，且一次写盘都不调用', async () => {
  const cases = [
    ['抓取失败', { kind: 'failed', reason: '连接超时' }, /连接超时/],
    ['没有可抓取链接', { kind: 'no-link' }, /没有可抓取/],
    ['空块列表', { kind: 'cached', article: cachedArticle([]) }, /没有可导出的正文/],
    ['blocks 缺失', { kind: 'cached', article: cachedArticle(undefined) }, /没有可导出的正文/],
  ]
  for (const [label, loaded, messagePattern] of cases) {
    const store = createMemoryStore()
    store.items.set(ITEM_ID, itemRecord())
    const writes = []
    const result = await exportArticle(
      serviceDeps(store, async () => loaded, (path, content) => writes.push({ path, content })),
      { itemId: ITEM_ID, day: DAY },
    )
    assert.equal(result.ok, false, label)
    assert.equal(result.code, 'no-article', label)
    assert.match(result.message, messagePattern, label)
    assert.equal(writes.length, 0, label + '：不许写盘')
  }
})

test('导出：条目不存在回 not-found；冷却原样带既有文案', async () => {
  const store = createMemoryStore()
  const notFound = await exportArticle(
    serviceDeps(store, async () => ({ kind: 'not-found' }), () => assert.fail('不该写盘')),
    { itemId: ITEM_ID, day: DAY },
  )
  assert.equal(notFound.ok, false)
  assert.equal(notFound.code, 'not-found')

  store.items.set(ITEM_ID, itemRecord())
  const cooldown = await exportArticle(
    serviceDeps(store, async () => ({ kind: 'cooldown', waitSeconds: 12, message: '刚刚取过这篇正文，请 12 秒后再试' }), () => assert.fail('不该写盘')),
    { itemId: ITEM_ID, day: DAY },
  )
  assert.equal(cooldown.ok, false)
  assert.equal(cooldown.code, 'cooldown')
  assert.equal(cooldown.message, '刚刚取过这篇正文，请 12 秒后再试')
})

test('导出成功：文件内容无 front matter、正文按块渲染，用户状态不变、陌生文件仍在', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rss-export-ok-'))
  try {
    const store = createMemoryStore()
    store.items.set(ITEM_ID, itemRecord({
      title: '我的 标题', readAt: '2026-12-01T08:00:00.000Z', starred: true, keptUnread: true,
    }))
    const tag = await store.createTag('稍后读')
    await store.setItemTags(ITEM_ID, [tag.id])
    writeFileSync(join(dir, '陌生文件.txt'), '不要删我')

    const blocks = [
      { kind: 'h', level: 2, text: '小节' },
      { kind: 'p', text: '第一段。' },
      { kind: 'pre', text: 'const a = 1' },
      { kind: 'p', runs: [{ kind: 'strong', text: '重点' }, { kind: 'link', text: '链接', href: 'https://ex.test/x' }] },
    ]
    const before = {
      readAt: store.item(ITEM_ID).readAt,
      starred: store.item(ITEM_ID).starred,
      keptUnread: store.item(ITEM_ID).keptUnread,
      tags: store.itemTags(ITEM_ID),
      ids: store.allItems().map(([id]) => id).sort(),
    }

    const result = await exportArticle(
      serviceDeps(store, async () => ({ kind: 'cached', article: cachedArticle(blocks) }), writeExportFile, dir),
      { itemId: ITEM_ID, day: DAY },
    )
    assert.equal(result.ok, true)
    const expectedPath = join(dir, exportFileName('我的 标题', DAY, ITEM_ID))
    assert.equal(result.path, expectedPath)
    assert.equal(result.bytes, Buffer.byteLength(readFileSync(expectedPath, 'utf8')))
    const content = readFileSync(expectedPath, 'utf8')
    assert.equal(
      content,
      '## 小节\n\n第一段。\n\n```\nconst a = 1\n```\n\n**重点**[链接](https://ex.test/x)\n',
    )
    assert.ok(!content.startsWith('---'), '票 02 不写 front matter')

    assert.deepEqual({
      readAt: store.item(ITEM_ID).readAt,
      starred: store.item(ITEM_ID).starred,
      keptUnread: store.item(ITEM_ID).keptUnread,
      tags: store.itemTags(ITEM_ID),
      ids: store.allItems().map(([id]) => id).sort(),
    }, before)
    assert.equal(readFileSync(join(dir, '陌生文件.txt'), 'utf8'), '不要删我')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('导出幂等：同一篇两次同路径，文件数不变', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rss-export-idem-'))
  try {
    const store = createMemoryStore()
    store.items.set(ITEM_ID, itemRecord())
    const deps = serviceDeps(
      store,
      async () => ({ kind: 'cached', article: cachedArticle([{ kind: 'p', text: '正文' }]) }),
      writeExportFile,
      dir,
    )
    const first = await exportArticle(deps, { itemId: ITEM_ID, day: DAY })
    const second = await exportArticle(deps, { itemId: ITEM_ID, day: DAY })
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    assert.equal(first.path, second.path)
    assert.equal(readdirSync(dir).filter((name) => name.endsWith('.md')).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('写盘失败：目标文件内容不变，同目录没有 .tmp 残留', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rss-export-fail-'))
  const target = join(dir, exportFileName('导出标题', DAY, ITEM_ID))
  try {
    writeFileSync(target, '旧内容')
    chmodSync(dir, 0o500)

    const store = createMemoryStore()
    store.items.set(ITEM_ID, itemRecord())
    const result = await exportArticle(
      serviceDeps(
        store,
        async () => ({ kind: 'cached', article: cachedArticle([{ kind: 'p', text: '新正文' }]) }),
        writeExportFile,
        dir,
      ),
      { itemId: ITEM_ID, day: DAY },
    )

    assert.equal(result.ok, false)
    assert.equal(result.code, 'write-failed')
    assert.match(result.message, /EACCES|EPERM|permission denied/i)
    assert.equal(readFileSync(target, 'utf8'), '旧内容')
    assert.deepEqual(readdirSync(dir), [exportFileName('导出标题', DAY, ITEM_ID)])
    assert.ok(!existsSync(target + '.tmp'))
  } finally {
    chmodSync(dir, 0o700)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('写盘：新建父目录 0700、文件 0600，已存在目录不改权限', () => {
  const root = mkdtempSync(join(tmpdir(), 'rss-export-mode-'))
  try {
    const freshDir = join(root, 'nested', 'deeper')
    const freshFile = join(freshDir, 'a.md')
    writeExportFile(freshFile, 'x')
    assert.equal(statSync(freshDir).mode & 0o777, 0o700)
    assert.equal(statSync(freshFile).mode & 0o777, 0o600)

    const existingDir = join(root, 'existing')
    mkdirSync(existingDir, { mode: 0o755 })
    chmodSync(existingDir, 0o755)
    writeExportFile(join(existingDir, 'b.md'), 'y')
    assert.equal(statSync(existingDir).mode & 0o777, 0o755, '已存在的目录不许被 chmod')
  } finally {
    chmodSync(root, 0o700)
    rmSync(root, { recursive: true, force: true })
  }
})
