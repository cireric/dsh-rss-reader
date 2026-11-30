/**
 * ItemView 的唯一投影（2026-11-30，架构改进候选 2）。
 *
 * 两个生产者原先各写一份字段表：`endpoints.ts` 的 buildOverview（记录路径）与
 * `search-worker.ts` 的 search（SQL 行路径）。这一层钉三件事：
 *   ① 投影本身逐字段搬（含可选字段缺席、空标签）；
 *   ② 同一逻辑条目走两条真路径（真 SQLite + overview + searchItems）得到逐字段相同的 ItemView；
 *   ③ 投影文件是零 node 依赖的叶子（worker 线程 import 安全）。
 *
 * 判据都从公开边界观察（itemViewOf / dispatch），不碰内部字段。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Config } from '../lib/config.js'
import { createDispatch } from '../lib/endpoints.js'
import { itemViewOf } from '../lib/item-view.js'
import { createSearch } from '../lib/search.js'
import { writeConfigFile } from '../lib/storage/config-file.js'
import { openDatabase, migrateSchema } from '../lib/storage/db.js'
import { createSqliteStore } from '../lib/store-sqlite.js'
import { deps } from './helpers/reader-store-memory.mjs'

const SRC = fileURLToPath(new URL('../src', import.meta.url))

const FULL_RECORD = {
  feedId: 'f1',
  title: '标题',
  link: 'https://site.example/a',
  publishedAt: '2026-11-01T00:00:00.000Z',
  summary: '摘要',
  author: '张三',
  fetchedAt: '2026-11-02T00:00:00.000Z',
  readAt: '2026-11-03T00:00:00.000Z',
  starred: true,
  keptUnread: true,
}

test('itemViewOf：逐字段投影，可选字段缺席时保持 undefined，空标签回 []', () => {
  assert.deepEqual(itemViewOf({ id: 'i1', record: FULL_RECORD, feedTitle: '甲源', tagIds: ['t1', 't2'] }), {
    id: 'i1',
    feedId: 'f1',
    feedTitle: '甲源',
    title: '标题',
    author: '张三',
    link: 'https://site.example/a',
    publishedAt: '2026-11-01T00:00:00.000Z',
    fetchedAt: '2026-11-02T00:00:00.000Z',
    readAt: '2026-11-03T00:00:00.000Z',
    starred: true,
    keptUnread: true,
    summary: '摘要',
    tagIds: ['t1', 't2'],
  })

  const minimal = { feedId: 'f2', title: '只有必填', link: 'https://site.example/b', fetchedAt: '2026-11-02T00:00:00.000Z', starred: false }
  assert.deepEqual(itemViewOf({ id: 'i2', record: minimal, feedTitle: '乙源', tagIds: [] }), {
    id: 'i2',
    feedId: 'f2',
    feedTitle: '乙源',
    title: '只有必填',
    author: undefined,
    link: 'https://site.example/b',
    publishedAt: undefined,
    fetchedAt: '2026-11-02T00:00:00.000Z',
    readAt: undefined,
    starred: false,
    keptUnread: undefined,
    summary: undefined,
    tagIds: [],
  })
})

test('两条生产路径对同一逻辑条目给出逐字段相同的 ItemView（overview ↔ searchItems）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rss-item-view-'))
  const dbPath = join(dir, 'rss.db')
  const configPath = join(dir, 'config.json')
  const feed = 'https://example.test/feed'
  writeConfigFile(configPath, { version: 1, feeds: { [feed]: { url: feed, title: '甲源' } } })
  const db = openDatabase(dbPath)
  migrateSchema(db)
  const store = createSqliteStore(db, configPath)
  const search = createSearch(dbPath)
  try {
    await store.saveItem('same', {
      feedId: feed,
      title: '唯一标题词',
      link: 'https://site.example/post/1',
      publishedAt: '2026-11-01T00:00:00.000Z',
      summary: '摘要',
      author: '张三',
      fetchedAt: '2026-11-02T00:00:00.000Z',
      readAt: '2026-11-03T00:00:00.000Z',
      starred: true,
      keptUnread: true,
    })
    const tag = await store.createTag('技术')
    await store.setItemTags('same', [tag.id])

    const dispatch = createDispatch({ ...deps(store, Config({})), searchItems: search.run })
    const overview = await dispatch('overview', {})
    assert.equal(overview.ok, true, JSON.stringify(overview))
    const searched = await dispatch('searchItems', { text: '唯一标题词' })
    assert.equal(searched.ok, true, JSON.stringify(searched))

    const fromOverview = overview.value.items.find((item) => item.id === 'same')
    const fromSearch = searched.value.items.find((item) => item.id === 'same')
    assert.ok(fromOverview !== undefined, '前置条件：overview 必须包含该条目')
    assert.ok(fromSearch !== undefined, '前置条件：搜索必须命中该条目')
    assert.deepEqual(fromSearch, fromOverview, '两条读路径必须交出同一份 ItemView')
  } finally {
    await search.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('item-view.ts 是零 node 依赖的叶子（search-worker 线程可 import）', () => {
  const source = readFileSync(join(SRC, 'item-view.ts'), 'utf8')
  assert.equal(/from\s+['"]node:/.test(source), false, '不许 import node: 内建')
  const valueImports = source.split('\n').filter((line) => /^import\s/.test(line) && !/^import\s+type\s/.test(line))
  assert.deepEqual(valueImports, [], '只许 import type（运行期零依赖）')
})
