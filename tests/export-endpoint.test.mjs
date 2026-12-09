/**
 * 导出端点（票 02）：薄装配 —— 解析入参 → 调导出服务 → 组装 `{ path, bytes }`。
 *
 * 用真实 `createDispatch` + 内存 store + **当前 revision 的正文缓存**，所以成功路径不出网；
 * `fetchArticleImpl` 故意设成会抛错，任何意外抓取都会让用例立刻暴露，而不是悄悄联网。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore } from '../lib/memory-store.js'
import { createDispatch } from '../lib/endpoints.js'
import { Config } from '../lib/config.js'
import { EXTRACTOR_REVISION } from '../lib/article.js'
import { exportFileName } from '../lib/article-export.js'

const FEED_ID = 'https://feed.example.com/atom.xml'
const ITEM_ID = 'abcdef0123456789abcdef0123456789'
const DAY = '2026-12-09'
const FETCHED_AT = '2026-12-09T01:00:00.000Z'

function makeDispatch(store, config) {
  return createDispatch({
    config,
    log: () => {},
    ready: () => store,
    refreshNow: async () => ({ outcome: 'not-ready', attempted: 0, total: 0 }),
    lastRefreshCompletedAt: () => undefined,
    articleAttempts: new Map(),
    fetchArticleImpl: async () => { throw new Error('缓存命中时不许出网') },
  })
}

function seedItem(store, overrides = {}) {
  store.items.set(ITEM_ID, {
    feedId: FEED_ID,
    title: '导出标题',
    link: 'https://ex.test/article',
    publishedAt: '2026-12-08T00:00:00.000Z',
    fetchedAt: FETCHED_AT,
    starred: false,
    ...overrides,
  })
}

test('exportArticle：缓存命中 → {path, bytes}，文件含标题/段落/围栏/链接/粗体', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rss-export-endpoint-'))
  try {
    const store = createMemoryStore()
    seedItem(store, {
      article: {
        fetchedAt: FETCHED_AT,
        revision: EXTRACTOR_REVISION,
        title: '导出标题',
        frameable: true,
        blocks: [
          { kind: 'h', level: 1, text: '文章标题' },
          { kind: 'p', text: '第一段。' },
          { kind: 'pre', text: 'const a = 1' },
          {
            kind: 'p',
            runs: [
              { kind: 'strong', text: '重点' },
              { kind: 'text', text: '与' },
              { kind: 'link', text: '链接', href: 'https://ex.test/x' },
            ],
          },
        ],
      },
    })

    const dispatch = makeDispatch(store, Config({ exportDir: dir }))
    const result = await dispatch('exportArticle', { itemId: ITEM_ID, day: DAY })

    assert.equal(result.ok, true)
    const expectedPath = join(dir, exportFileName('导出标题', DAY, ITEM_ID))
    assert.equal(result.value.path, expectedPath)
    assert.ok(existsSync(result.value.path))
    const content = readFileSync(result.value.path, 'utf8')
    assert.equal(result.value.bytes, Buffer.byteLength(content))
    for (const expected of ['# 文章标题', '第一段。', '```', '**重点**', '[链接](https://ex.test/x)']) {
      assert.ok(content.includes(expected), '文件应包含 ' + expected)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('exportArticle：无正文回 no-article，目录里没有新文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rss-export-empty-'))
  try {
    const store = createMemoryStore()
    // 空 link 让取数路径走 no-link（无需出网）；导出把它映射成 no-article。
    seedItem(store, { link: '' })
    const dispatch = makeDispatch(store, Config({ exportDir: dir }))
    const result = await dispatch('exportArticle', { itemId: ITEM_ID, day: DAY })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'no-article')
    assert.deepEqual(readdirSync(dir), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('exportArticle：相对导出目录在写盘前被 bad-request 拒绝', async () => {
  const store = createMemoryStore()
  seedItem(store)
  const dispatch = makeDispatch(store, Config({ exportDir: 'relative/notes' }))
  const result = await dispatch('exportArticle', { itemId: ITEM_ID, day: DAY })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'bad-request')
  assert.match(result.error.message, /导出目录必须是绝对路径：relative\/notes/)
})

test('exportArticle：裸相对目录 notes 在写盘前被 bad-request 拒绝', async () => {
  const store = createMemoryStore()
  seedItem(store)
  const dispatch = makeDispatch(store, Config({ exportDir: 'notes' }))
  const result = await dispatch('exportArticle', { itemId: ITEM_ID, day: DAY })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'bad-request')
  assert.match(result.error.message, /导出目录必须是绝对路径：notes/)
})

test('exportArticle：day 只接受 YYYY-MM-DD', async () => {
  const store = createMemoryStore()
  seedItem(store)
  const dispatch = makeDispatch(store, Config({ exportDir: '/tmp/never-used' }))
  for (const day of ['2026/12/09', '2026-12-9', '2026-02-30', 'today']) {
    const result = await dispatch('exportArticle', { itemId: ITEM_ID, day })
    assert.equal(result.ok, false, day)
    assert.equal(result.error.code, 'bad-request', day)
  }
})
