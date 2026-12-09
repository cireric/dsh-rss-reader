/**
 * 导出目录可配置（票 06）：设置页保存的**原始 `~` 值** → 宿主展开 → 真实写盘。
 *
 * 这一层钉的是「存储形态」与「变形点只有一处」：settings.json / snapshot / config 里都必须是
 * `~/notes`，只有 exportArticle 真正落盘时才知道绝对路径。测试通过临时设置 `$HOME` 把展开
 * 目标关进沙箱（`os.homedir()` 每次调用都读 `$HOME`），所以断言的绝对路径不是猜的。
 *
 * 目录权限同样在这层再钉一次（spec：创建时 0700、已存在不改）：走真实 dispatch + 真实
 * `writeExportFile`，而不是直接调写盘 helper。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EXTRACTOR_REVISION } from '../lib/article.js'
import { exportFileName } from '../lib/article-export.js'
import { Config } from '../lib/config.js'
import { createDispatch } from '../lib/endpoints.js'
import { createMemoryStore } from '../lib/memory-store.js'
import { createSettingsControl } from '../lib/settings-control.js'

const ITEM_ID = 'abcdef0123456789abcdef0123456789'
const DAY = '2026-12-09'
const FETCHED_AT = '2026-12-09T01:00:00.000Z'
const TITLE = '导出标题'

function seedItem(store) {
  store.items.set(ITEM_ID, {
    feedId: 'https://feed.example.com/atom.xml',
    title: TITLE,
    link: 'https://ex.test/article',
    publishedAt: '2026-12-08T00:00:00.000Z',
    fetchedAt: FETCHED_AT,
    starred: false,
    article: {
      fetchedAt: FETCHED_AT,
      revision: EXTRACTOR_REVISION,
      title: TITLE,
      frameable: true,
      blocks: [{ kind: 'p', text: '导出正文' }],
    },
  })
}

function makeDispatch(store, config, settings) {
  return createDispatch({
    config,
    log: () => {},
    ready: () => store,
    refreshNow: async () => ({ outcome: 'not-ready', attempted: 0, total: 0 }),
    lastRefreshCompletedAt: () => undefined,
    articleAttempts: new Map(),
    fetchArticleImpl: async () => { throw new Error('缓存命中时不许出网') },
    ...(settings === undefined ? {} : { settings }),
  })
}

/** 临时把 `$HOME` 指到沙箱目录；返回恢复函数（防止污染同进程里的其它用例）。 */
function useTempHome(root) {
  const previous = process.env['HOME']
  process.env['HOME'] = root
  return () => {
    if (previous === undefined) delete process.env['HOME']
    else process.env['HOME'] = previous
  }
}

test('exportDir：saveSettings 原样存 ~/notes，exportArticle 展开到 $HOME 下写盘，配置仍是 ~/notes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rss-export-dir-home-'))
  const restoreHome = useTempHome(root)
  try {
    const settingsPath = join(root, 'settings.json')
    const config = Config({})
    const settings = createSettingsControl({ config, settingsPath, log: () => {} })
    const store = createMemoryStore()
    seedItem(store)
    const dispatch = makeDispatch(store, config, settings)

    const saved = await dispatch('saveSettings', { patch: { exportDir: '~/notes' } })
    assert.equal(saved.ok, true, '设置页保存 ~/notes 必须成功')
    assert.equal(saved.value.settings.effective.exportDir, '~/notes', '快照里原样保留 ~')
    assert.equal(config.exportDir, '~/notes', '内存 config 也原样保留 ~（展开不发生在配置层）')
    assert.match(readFileSync(settingsPath, 'utf8'), /"exportDir"\s*:\s*"~\/notes"/,
      'settings.json 必须原样存 ~（读文件断言）')

    const exported = await dispatch('exportArticle', { itemId: ITEM_ID, day: DAY })
    assert.equal(exported.ok, true, '导出必须成功：' + (exported.ok ? '' : exported.error.message))
    const expected = join(root, 'notes', exportFileName(TITLE, DAY, ITEM_ID))
    assert.equal(exported.value.path, expected, '路径必须是 $HOME 展开后的绝对路径')
    assert.ok(existsSync(expected), '文件必须真实落盘')
    assert.match(readFileSync(expected, 'utf8'), /导出正文/, '文件内容是渲染后的正文')
    assert.equal(config.exportDir, '~/notes', '导出后配置仍是 ~/notes（展开只发生在写盘前一处）')
  } finally {
    restoreHome()
    rmSync(root, { recursive: true, force: true })
  }
})

test('exportDir：清空保存空串后，导出回落到默认 $HOME/.rss-reader', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rss-export-dir-empty-'))
  const restoreHome = useTempHome(root)
  try {
    const settingsPath = join(root, 'settings.json')
    const config = Config({})
    const settings = createSettingsControl({ config, settingsPath, log: () => {} })
    const store = createMemoryStore()
    seedItem(store)
    const dispatch = makeDispatch(store, config, settings)

    const cleared = await dispatch('saveSettings', { patch: { exportDir: '' } })
    assert.equal(cleared.ok, true, '空串是合法值（= 回落默认）')
    assert.equal(config.exportDir, '', '配置里存的是显式空串覆盖')

    const exported = await dispatch('exportArticle', { itemId: ITEM_ID, day: DAY })
    assert.equal(exported.ok, true)
    const expected = join(root, '.rss-reader', exportFileName(TITLE, DAY, ITEM_ID))
    assert.equal(exported.value.path, expected, '空串在写盘前回落到默认目录')
    assert.ok(existsSync(expected), '默认目录里的文件必须真实存在')
  } finally {
    restoreHome()
    rmSync(root, { recursive: true, force: true })
  }
})

test('exportDir：多级目录按需递归创建为 0700；已存在的 0755 目录不被改权限，文件 0600', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rss-export-dir-mode-'))
  const restoreHome = useTempHome(root)
  try {
    // ① 不存在的多级目录：deep/nested 两层都要被创建，且都是 0700。
    const freshConfig = Config({ exportDir: '~/deep/nested' })
    const freshStore = createMemoryStore()
    seedItem(freshStore)
    const fresh = await makeDispatch(freshStore, freshConfig)('exportArticle', { itemId: ITEM_ID, day: DAY })
    assert.equal(fresh.ok, true)
    const nested = join(root, 'deep', 'nested')
    assert.equal(statSync(nested).mode & 0o777, 0o700, '新建目录必须是 0700')
    assert.equal(statSync(join(root, 'deep')).mode & 0o777, 0o700, '中间层也必须是 0700')
    assert.equal(statSync(fresh.value.path).mode & 0o777, 0o600, '导出文件必须是 0600')

    // ② 已存在的目录：预置 0755，导出后仍是 0755（不 chmod 用户已有的目录）。
    const existing = join(root, 'existing')
    mkdirSync(existing, { mode: 0o755 })
    chmodSync(existing, 0o755)
    const existingConfig = Config({ exportDir: '~/existing' })
    const existingStore = createMemoryStore()
    seedItem(existingStore)
    const kept = await makeDispatch(existingStore, existingConfig)('exportArticle', { itemId: ITEM_ID, day: DAY })
    assert.equal(kept.ok, true)
    assert.ok(existsSync(kept.value.path))
    assert.equal(statSync(existing).mode & 0o777, 0o755, '已存在的目录不许被 chmod')
  } finally {
    restoreHome()
    rmSync(root, { recursive: true, force: true })
  }
})
