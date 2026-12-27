/**
 * 翻译客户端测试的共享夹具（R7 01）。
 *
 * #c6 起底层 DOM / React / bundle / RPC 在飞追踪收口到 `./dom-harness.mjs`；
 * 本文件只保留翻译与导出域的默认端点 adapter 和辅助构造函数，保持既有导出名不变。
 */
import { cleanupAllDom, DOM_STACK, domSkip, mountReaderDom } from './dom-harness.mjs'

export const STACK = DOM_STACK
export const skip = domSkip
export const cleanupAll = cleanupAllDom

const TUNABLE_DEFAULTS = {
  refreshFeedsPerRound: 20,
  refreshConcurrency: 5,
  minRefreshIntervalMs: 600000,
  cleanupAfterDays: 30,
  rsshubBase: '',
  translateProvider: '',
  translateModel: '',
  translateEffort: '',
  translateNoticeAck: false,
}

/** R7 02 的默认探测结果：可用、跟随会话默认，并且带一份可选的模型目录。 */
export const AVAILABLE_TRANSLATE_INFO = {
  available: true,
  route: { provider: 'p', model: 'm' },
  sessionDefault: { provider: 'p', model: 'm' },
  providers: [
    { provider: 'p', models: [
      { id: 'm', efforts: ['low', 'high'] },
      { id: 'm2', efforts: [] },
    ] },
  ],
}

/** 条目夹具：客户端列表需要的字段一次给全，避免各用例各拼一份半成品。 */
export function itemOf(id, overrides = {}) {
  return {
    id,
    feedId: 'f1',
    feedTitle: '源一',
    title: '条目 ' + id,
    link: 'https://example.com/' + id,
    publishedAt: '2026-11-20T00:00:00.000Z',
    fetchedAt: '2026-11-20T00:00:00.000Z',
    summary: '摘要',
    ...overrides,
  }
}

export function articleOf(id, blocks, overrides = {}) {
  return {
    itemId: id,
    cached: true,
    title: '文章 ' + id,
    blocks,
    contentVersion: 'rev1:' + id,
    ...overrides,
  }
}

/**
 * 起 DOM + 真实 Reader。
 *
 * @param items       条目表
 * @param articles    itemId → article 回包（或函数）
 * @param translateBatch 自定义翻译回包：接收 payload，返回 value 或 { error }
 * @param exportArticle 自定义导出回包：固定回包对象、函数（收 payload 返回回包），或 { error }
 */
export async function mount({
  items = [itemOf('a')], articles = {}, translateBatch,
  translateInfo = AVAILABLE_TRANSLATE_INFO, preferences = undefined,
  exportArticle = undefined,
  // R7 06：设置快照里的「首次外发已确认」标记。默认 true 表示「这个用户以前确认过」：
  // 01–05 的用例关注的是分批 / 失败 / 三态，不该被 06 的首次确认框统一改变前置条件；
  // 06 自己的确认用例显式传 false。
  noticeAck = true,
  onSaveSettings = undefined,
} = {}) {
  const storedItems = items.map((entry) => ({ ...entry }))
  const overviewNow = () => {
    const perFeedUnread = { f1: 0 }
    for (const entry of storedItems) {
      if (entry.readAt === undefined && perFeedUnread[entry.feedId] !== undefined) perFeedUnread[entry.feedId] += 1
    }
    return {
      feeds: [{ id: 'f1', title: '源一' }],
      items: storedItems,
      folders: [],
      tags: [],
      unread: Object.values(perFeedUnread).reduce((sum, count) => sum + count, 0),
      perFeedUnread,
      refreshed: false,
    }
  }
  const settings = {
    effective: { ...TUNABLE_DEFAULTS, translateNoticeAck: noticeAck },
    defaults: { ...TUNABLE_DEFAULTS },
    version: '0.1.0',
    dataDir: '/tmp/rss-reader',
    settingsPath: '/tmp/rss-reader/settings.json',
    readOnly: [],
  }

  const h = await mountReaderDom({
    tag: 'translate-harness',
    pressTarget: 'active',
    defaultAllowPending: true,
    rpc: async (endpoint, payload, { fail }) => {
      if (endpoint === 'settings') return { settings }
      if (endpoint === 'translateInfo') {
        return typeof translateInfo === 'function' ? translateInfo() : translateInfo
      }
      if (endpoint === 'viewPreferences') return { preferences }
      if (endpoint === 'saveViewPreferences') return { preferences: payload?.preferences }
      if (endpoint === 'saveSettings') {
        if (onSaveSettings !== undefined) await onSaveSettings(payload)
        Object.assign(settings.effective, payload?.patch ?? {})
        return { settings }
      }
      if (endpoint === 'overview' || endpoint === 'refresh') return overviewNow()
      if (endpoint === 'markRead' || endpoint === 'unmarkRead') {
        const ids = Array.isArray(payload?.itemIds) ? payload.itemIds : []
        for (const entry of storedItems) {
          if (!ids.includes(entry.id)) continue
          if (endpoint === 'markRead') entry.readAt = '2026-11-22T00:00:00.000Z'
          else delete entry.readAt
        }
        return { ...overviewNow(), changed: ids.length }
      }
      if (endpoint === 'article') {
        const article = typeof articles === 'function' ? articles(payload?.itemId) : articles[payload?.itemId]
        if (article === undefined) return { itemId: payload?.itemId, blocks: [{ kind: 'p', text: '正文' }], contentVersion: 'rev1:' + payload?.itemId }
        return article
      }
      if (endpoint === 'duplicateHints') return { hints: [] }
      if (endpoint === 'exportArticle') {
        const configured = typeof exportArticle === 'function' ? await exportArticle(payload) : exportArticle
        if (configured?.error !== undefined) fail(configured.error)
        if (configured !== undefined) return configured
        return { path: '/home/reader/.rss-reader/2026-11-20-条目 a-0123abcd.md', bytes: 2048 }
      }
      if (endpoint === 'saveReadingProgress') return { saved: true }
      if (endpoint === 'translateBatch') {
        if (translateBatch !== undefined) {
          const custom = await translateBatch(payload)
          if (custom?.error !== undefined) fail(custom.error)
          if (custom?.value !== undefined) return custom.value
        }
        return {
          model: 'fake/m',
          ...(payload?.title === undefined ? {} : { title: '译:' + payload.title }),
          items: (payload?.items ?? []).map((item) => ({ id: item.id, text: '译:' + item.text })),
        }
      }
      throw new Error('unknown-endpoint: ' + endpoint)
    },
  })

  return {
    win: h.win,
    store: h.store,
    requests: h.requests,
    calls: h.calls,
    createStore: h.createStore,
    exports: h.exports,
    press: h.press,
    settle: h.settle,
    waitFor: h.waitFor,
    cleanup: h.cleanup,
    remount: h.remount,
    $: h.$,
    $$: h.$$,
  }
}

/** 打开某条目正文页并等它渲染完成。 */
export async function openArticle(h, itemId) {
  await h.store.load('overview')
  await h.settle()
  h.store.select(itemId)
  await h.store.openArticle()
  await h.waitFor(() => h.store.get().view === 'article' && h.store.get().article?.itemId === itemId, { label: '进入 ' + itemId + ' 正文页' })
  await h.settle()
  const body = h.$('article.dsh-rss-article-column')
  if (body === null) throw new Error('正文列没有渲染')
  return body
}
