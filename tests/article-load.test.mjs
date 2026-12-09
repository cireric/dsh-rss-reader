/**
 * 按需正文取数函数（src/article-load.ts）的行为护栏。
 *
 * 这张票是预重构：端点原来的内联逻辑必须原样搬走，导出才能复用同一份判据。既有端点用例
 * （reading-progress / article-markread-race）继续跑；这里补的是**新接缝**上直接可观测的四项
 * 行为 —— 缓存命中不抓、失败原因合并进当前记录、成功写回正文缓存、每次真实抓取记冷却。
 * 不锁实现：只看 loadArticle 返回的判别式结果与 store 的最终记录。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EXTRACTOR_REVISION } from '../lib/article.js'
import { loadArticle } from '../lib/article-load.js'
import { Config } from '../lib/config.js'
import { createDispatch } from '../lib/endpoints.js'
import { createMemoryStore } from '../lib/memory-store.js'
import { armConcurrentRead } from './helpers/reader-store-memory.mjs'

const ROUND = '2026-01-01T00:00:00.000Z'
const LATER = '2026-01-01T00:00:01.000Z'

const item = (over = {}) => ({
  feedId: 'https://feed.example/rss',
  title: '标题',
  link: 'https://site.example/post',
  fetchedAt: ROUND,
  starred: false,
  ...over,
})

const okArticle = (over = {}) => ({
  kind: 'ok',
  title: '正文标题',
  blocks: [{ kind: 'p', text: '正文' }],
  frameable: true,
  ...over,
})

const depsOf = (store, over = {}) => ({
  store,
  articleAttempts: new Map(),
  config: Config({}),
  log: () => {},
  revision: EXTRACTOR_REVISION,
  ...over,
})

test('缓存命中：修订号等于当前版本 ⇒ 直接返回缓存，不抓取、不记冷却', async () => {
  const store = createMemoryStore()
  const cached = {
    fetchedAt: ROUND,
    revision: EXTRACTOR_REVISION,
    title: '缓存标题',
    blocks: [{ kind: 'p', text: '缓存正文' }],
    paragraphs: ['旧段落'],
  }
  await store.saveItem('a', item({ article: cached }))
  let calls = 0
  const deps = depsOf(store, {
    fetchArticleImpl: async () => {
      calls += 1
      return okArticle()
    },
  })

  const result = await loadArticle('a', deps)

  assert.equal(result.kind, 'cached')
  assert.equal(result.article.title, '缓存标题')
  assert.equal(calls, 0, '命中缓存不许出网')
  assert.equal(deps.articleAttempts.has('a'), false, '命中缓存不是一次「真实抓取」，不记冷却')
})

test('抓取失败：原因合并进当前记录，不抹掉窗口内并发写入的 readAt', async () => {
  const store = createMemoryStore()
  store.items.set('a', item())
  armConcurrentRead(store, 'a', LATER)
  const deps = depsOf(store, {
    fetchArticleImpl: async () => ({ kind: 'failed', reason: 'HTTP 500' }),
  })

  const result = await loadArticle('a', deps)

  assert.equal(result.kind, 'failed')
  assert.equal(result.reason, 'HTTP 500')
  assert.equal(store.item('a').readAt, LATER, '失败写回必须基于当前记录，而不是抓取前快照')
  assert.equal(store.item('a').articleFailure, 'HTTP 500', '失败原因必须留下')
  assert.equal(store.item('a').article, undefined, '失败时不该产生正文缓存')
  assert.equal(typeof deps.articleAttempts.get('a'), 'number', '失败的抓取也要记冷却时间戳')
})

test('抓取成功：写回正文缓存并清掉旧失败原因，基准是当前记录', async () => {
  const store = createMemoryStore()
  store.items.set('a', item({ articleFailure: '旧的失败原因' }))
  armConcurrentRead(store, 'a', LATER)
  const deps = depsOf(store, {
    fetchArticleImpl: async () => okArticle({ title: '新正文', blocks: [{ kind: 'p', text: '新块' }] }),
  })

  const result = await loadArticle('a', deps)

  assert.equal(result.kind, 'fetched')
  const saved = store.item('a')
  assert.equal(saved.readAt, LATER, '成功写回也要基于当前记录，不抹掉并发写入')
  assert.equal(saved.articleFailure, undefined, '成功取到正文后旧失败原因要被清掉')
  assert.equal(saved.article.revision, EXTRACTOR_REVISION, '新缓存必须盖当前抽取器版本')
  assert.equal(saved.article.title, '新正文')
  assert.deepEqual(saved.article.blocks, [{ kind: 'p', text: '新块' }])
  assert.equal(typeof saved.article.fetchedAt, 'string', '缓存要记抓取时间')
  assert.equal(typeof deps.articleAttempts.get('a'), 'number', '真实抓取成功也要记冷却时间戳')
})

test('冷却命中：不抓取，回与端点完全相同的文案', async () => {
  const store = createMemoryStore()
  store.items.set('a', item())
  const attempts = new Map([['a', Date.now() - 1000]])
  let calls = 0
  const deps = depsOf(store, {
    articleAttempts: attempts,
    config: Config({ articleCooldownMs: 30000 }),
    fetchArticleImpl: async () => {
      calls += 1
      return okArticle()
    },
  })

  const result = await loadArticle('a', deps)

  assert.equal(result.kind, 'cooldown')
  assert.equal(calls, 0, '冷却期内不许抓取')
  assert.match(result.message, /^刚刚取过这篇正文，请 \d+ 秒后再试$/)
})

/** article 端点只做映射：这里钉住两个「既有信封」不因抽取而改变。 */
function makeDispatch(store, over = {}) {
  return createDispatch({
    config: Config({}),
    log: () => {},
    ready: () => store,
    refreshNow: async () => ({ outcome: 'not-ready', attempted: 0, total: 0 }),
    lastRefreshCompletedAt: () => undefined,
    articleAttempts: new Map(),
    ...over,
  })
}

test('article 端点：没有可抓取的链接仍映射成 bad-request', async () => {
  const store = createMemoryStore()
  store.items.set('a', item({ link: '' }))

  const result = await makeDispatch(store)('article', { itemId: 'a' })

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'bad-request')
  assert.equal(result.error.message, '该条目没有可抓取的链接')
})

test('article 端点：冷却命中仍回 cooldown 码与同一句文案', async () => {
  const store = createMemoryStore()
  store.items.set('a', item())
  const attempts = new Map([['a', Date.now() - 1000]])

  const result = await makeDispatch(store, {
    config: Config({ articleCooldownMs: 30000 }),
    articleAttempts: attempts,
  })('article', { itemId: 'a' })

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'cooldown')
  assert.match(result.error.message, /^刚刚取过这篇正文，请 \d+ 秒后再试$/)
})
