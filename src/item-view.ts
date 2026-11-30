/**
 * 条目视图（ItemView）的**唯一投影**：记录 → wire 形状。
 *
 * 为什么单独成模块（2026-11-30，架构改进候选 2）：同一张字段表原先写在两个生产者里 ——
 * `endpoints.ts` 的 buildOverview（记录路径）与 `search-worker.ts` 的 search（SQL 行路径）。
 * 给 ItemView 加一个展示字段要改两处、两种输入形状，而且没有任何用例对账；GLOSSARY 的
 * 「条目视图」只说「记录与视图两边都要显式决定」，没说出实际有两条读路径。
 *
 * **零 node 依赖**：search-worker 在独立线程里 import 它（与 `article-text.ts` / `author.ts`
 * 同一条纪律）。`ItemRecord` / `ItemView` 都是 type-only import，编译后本文件没有任何运行时依赖。
 *
 * 只搬字段，不做归一化：记录已经由写侧（normalizeAuthor / 0-1 布尔）与读侧（toItemRecord）
 * 归一过了；这里再归一就是第二处判据。
 */
import type { ItemRecord } from './domain.js'
import type { ItemView } from './shared.js'

export interface ItemViewSource {
  /**
   * 条目稳定 id。`ItemRecord` 里**没有**它 —— id 是映射的键，所以单独传。
   * 与 feedTitle 同为 string，用对象参数是为了不让调用方把两个位置传反。
   */
  readonly id: string
  readonly record: ItemRecord
  /** 该条目所属源的标题。源不存在时由调用方决定怎么报错（两条路径的文案不同）。 */
  readonly feedTitle: string
  /** 该条目的标签 id（调用方已批量取好）；空 = 没有标签。 */
  readonly tagIds: readonly string[]
}

export function itemViewOf({ id, record, feedTitle, tagIds }: ItemViewSource): ItemView {
  return {
    id,
    feedId: record.feedId,
    feedTitle,
    title: record.title,
    author: record.author,
    link: record.link,
    publishedAt: record.publishedAt,
    fetchedAt: record.fetchedAt,
    readAt: record.readAt,
    starred: record.starred,
    keptUnread: record.keptUnread,
    summary: record.summary,
    // 空标签也回 []（不是 undefined）：两条生产路径一直如此，客户端按数组用。
    tagIds: [...tagIds],
  }
}
