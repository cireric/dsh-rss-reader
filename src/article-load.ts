/**
 * 按需正文的**取数判据**（缓存命中 / 冷却 / 抓取 / 写回）集中在这里，供读取端点与导出共用。
 *
 * 为什么单独成模块而不是留在 `endpoints.ts` 的 handler 里：导出要读同一篇正文，若在导出侧
 * 再写一遍「什么时候重抓、抓完存不存」，两份判据迟早分家 —— 用户会看到「屏幕上是一份正文，
 * 导出的文件是另一份」。这里只做**取数**，回包形状由调用方映射（端点回既有信封，导出把
 * `failed` / `no-link` 映射成「没有正文」）。
 *
 * ⚠️ 本模块是 **host-only**：它 import 了 `article.ts`（`node:crypto` + 出网抓取）与存储类型，
 * 不能从 `src/client/**` 或会被打进客户端 bundle 的纯模块里引用（见 `docs/pitfalls.md` §1.7b）。
 */
import { blocksToText, fetchArticle } from './article.js'
import { rebuildItem, type ArticleRecord } from './domain.js'
import type { Config } from './config.js'
import type { ReaderStore } from './store.js'

/** 取数需要的宿主依赖；端点与导出各传各的那一份，不读全局。 */
export interface ArticleLoadDeps {
  readonly store: ReaderStore
  /** 冷却时间戳：会话级 Map，键是条目 id（与端点既有语义一致）。 */
  readonly articleAttempts: Map<string, number>
  readonly config: Pick<Config, 'articleCooldownMs' | 'timeoutMs' | 'articleMaxBytes'>
  readonly log: (message: string) => void
  /**
   * 当前抽取器版本：缓存命中要求 `article.revision === revision`，新抓的正文也盖上这个值。
   * 由调用方传同一份常量（`ARTICLE_REVISION`），避免这里再写一个会漂的副本。
   */
  readonly revision: number
  /** 外部取消信号（HTTP 断开或插件卸载）。 */
  readonly signal?: AbortSignal
  /**
   * 抓取实现（测试注入；生产不传）。默认走真实 `fetchArticle` —— 与抽取前端点用的是同一个
   * 函数，不把「测试才关心的接缝」变成生产分支。
   */
  readonly fetchArticleImpl?: typeof fetchArticle
}

/**
 * 取数结果：**判别式联合**，不含展示形状。
 *
 * `failed` / `no-link` 是「没有可用的正文」的两种原因，导出侧要把它们都映射成 `no-article`；
 * 端点则维持既有语义（`failed` 回 `{ cached: false, failure }`，`no-link` 回 `bad-request`）。
 * `cooldown` 带上已经算好的文案，保证两处用的是同一句话。
 */
export type ArticleLoadResult =
  | { readonly kind: 'not-found' }
  | { readonly kind: 'cached'; readonly article: ArticleRecord }
  | { readonly kind: 'fetched'; readonly article: ArticleRecord }
  | { readonly kind: 'failed'; readonly reason: string }
  | { readonly kind: 'cooldown'; readonly waitSeconds: number; readonly message: string }
  | { readonly kind: 'no-link' }

/**
 * 按需取一篇正文：先看缓存，再冷却，最后才抓原站。
 *
 * 四项既有行为必须原样保留（导出与阅读共用同一份判据）：
 * 1. 缓存修订号等于当前版本 ⇒ 直接命中，不抓、不记冷却；
 * 2. 抓取失败 ⇒ 把失败原因**合并进当前记录**（`updateItem`，不能用抓取前快照整体写回）；
 * 3. 抓取成功 ⇒ 写回正文缓存（`updateItem` + `rebuildItem`，基准是**当前**记录）；
 * 4. 每次真实抓取（无论成败）⇒ 记一次冷却时间戳。
 */
export async function loadArticle(itemId: string, deps: ArticleLoadDeps): Promise<ArticleLoadResult> {
  const existing = deps.store.item(itemId)
  if (existing === undefined) return { kind: 'not-found' }

  // 命中缓存的前提：**缓存的内容版本等于当前版本**。
  // 老缓存（升级前抓的，只有纯文本 paragraphs）没有版本号 ⇒ 判为过期、自动重抓一次。
  // 否则模型升级后老缓存会永远挡住新逻辑——实测：9 条老缓存导致「图片怎么都不显示」。
  if (existing.article !== undefined && existing.article.revision === deps.revision) {
    return { kind: 'cached', article: existing.article }
  }
  if (existing.link === '') return { kind: 'no-link' }

  const lastAt = deps.articleAttempts.get(itemId)
  if (lastAt !== undefined && Date.now() - lastAt < deps.config.articleCooldownMs) {
    const wait = Math.ceil((deps.config.articleCooldownMs - (Date.now() - lastAt)) / 1000)
    return { kind: 'cooldown', waitSeconds: wait, message: '刚刚取过这篇正文，请 ' + wait + ' 秒后再试' }
  }
  deps.articleAttempts.set(itemId, Date.now())

  deps.log('取正文：' + existing.link)
  const fetchArticleImpl = deps.fetchArticleImpl ?? fetchArticle
  const fetched = await fetchArticleImpl(existing.link, {
    timeoutMs: deps.config.timeoutMs,
    maxBytes: deps.config.articleMaxBytes,
  }, deps.signal)
  if (fetched.kind === 'failed') {
    if (deps.signal?.aborted) return { kind: 'failed', reason: fetched.reason }
    // 失败原因存进条目：用户重开时能看到，且不必再等一次网络往返。
    // ⚠️ 必须**合并进当前记录**（updateItem），不能用抓取前那份 existing 快照整体写回 ——
    // 抓取窗口里客户端并发发出的 markRead 已经把 readAt 写进去了，用旧快照写回会把它抹掉。
    // 2026-10-10 用户实测：详情页逐篇读，已读状态丢失（缓存命中的条目因早退不写盘而幸免）。
    await deps.store.updateItem(itemId, (current) => ({ ...current, articleFailure: fetched.reason }))
    deps.log('取正文失败：' + existing.link + ' → ' + fetched.reason)
    return { kind: 'failed', reason: fetched.reason }
  }
  const article = {
    fetchedAt: new Date().toISOString(),
    revision: deps.revision,
    title: fetched.title,
    blocks: fetched.blocks,
    frameable: fetched.frameable,
  }
  // 成功要清掉旧的失败原因：交给 rebuildItem（它按 schema 字段表搬运，不会漏字段）。
  // 基准必须是**当前**记录、不是抓取前的 existing —— 否则会抹掉窗口期内的并发写
  // （readAt），与上面失败路径同一个丢失更新（用户实测的那个 bug）。
  await deps.store.updateItem(itemId, (current) =>
    rebuildItem(current, { omit: ['articleFailure'], set: { article } }))
  deps.log('取正文成功：' + existing.link + '（' + fetched.blocks.length + ' 块 ' +
    blocksToText(fetched.blocks).length + ' 字符）')
  return { kind: 'fetched', article }
}
