/**
 * `ReaderStore` 契约：两个存储适配器（生产 `store-sqlite.ts` / 测试 `memory-store.ts`）必须满足的
 * 38 个方法，以及四个按域切片的窄接口。
 *
 * 2026-12-01（候选 5）：旧存储域适配器 `createStore` 与 `readerDomain` 已退役 —— 它们只被测试当
 * 差分对照，却让本模块继续依赖 `@deepseek-ai/dsh-storage-domain`。现在这里只剩接口与类型。
 */
import type { CursorRecord, FeedRecord, ItemRecord, TagRecord } from './domain.js'
import type { FolderView, TagView } from './shared.js'
import type { ArticleEntry, CleanupRow } from './retention.js'
import type { FeedIntent } from './feed-intent.js'
import type { Cursor } from './cursor.js'
import type { DisplayWindowBounds } from './display-window.js'
import type { UnreadSplit } from './unread.js'
import type { ViewPreferences } from './preferences.js'
import type { DuplicateRow } from './duplicates.js'

/**
 * 清理候选行：**判据字段**（供 selectCleanup 复跑）与**释放量原料**一次带齐。
 *
 * 为什么把释放量的原料也放进候选：调用方拿 id 逐条 `item(id)` 回读，在几千条候选下就是几千次
 * 点读 —— 与「扫描族归零」（spec §3.1）是同一件事的另一种形状。
 */
export interface CleanupCandidate extends CleanupRow {
  /** 正文缓存的字符数（articleCharsOf 的口径 —— 与 client 看到的「释放约 X KB」同源）。 */
  readonly articleChars: number
  /**
   * 摘要字符数。原先 freedChars 只算正文、漏了摘要，而摘要同样是这条条目占的字节；
   * 释放量是**如实汇报**（客户端直接显示它），所以两头都要算。
   */
  readonly summaryChars: number
}

/**
 * 按域切片的**窄接口**（票据 03）。
 *
 * 为什么用 `Pick<ReaderStore, …>` 而不是另写四份方法清单：另写就是第二份真值 —— 给 ReaderStore
 * 加一个方法，四份清单都要跟着改，而「两处各写一遍」正是本仓库反复付学费的地方。Pick 从根上
 * 保证切片与主接口永远一致。
 *
 * 用途：调用方只声明自己真正用到的那片，替身也只需要满足自己那一片。逐步替换即可 ——
 * 端点上下文（EndpointCtx.store）目前仍是完整 ReaderStore，收窄它是 33 个端点的活，不在这一轮。
 */
export type PagingStore = Pick<ReaderStore, 'listRecent'>
/** 未读账：判据来自 unreadPerFeed，**键域**来自 listFeeds（0 未读的源也要留 0）。 */
export type UnreadStore = Pick<ReaderStore, 'unreadPerFeed' | 'unreadSplit' | 'listFeeds'>
/** 清理：候选由存储侧成本过滤，删除由调用方按判据执行。 */
export type CleanupStore = Pick<ReaderStore, 'listCleanupCandidates' | 'deleteItem'>
/** 标签批量读：列表/搜索页每行一次查询的替代品。 */
export type TagBatchStore = Pick<ReaderStore, 'tagIdsForItems'>

export interface ReaderStore {
  feed(feedId: string): FeedRecord | undefined
  saveFeed(feedId: string, record: FeedRecord): Promise<void>
  /**
   * **按意图变更**订阅（H4）：字段合并规则收在 src/feed-intent.ts 一处，调用方只声明
   * 「这次是什么事」—— 五个镜像白名单（refresh×3 + opmlImport/addFeed×2）的收拢点。
   * 原子读改写（KvTable.update，与 updateItem 同形）：并发窗口内别的写者不会被旧快照盖掉。
   * 源不存在时按存储域语义拒绝（与 updateItem 同一条纪律：先确认在，别用「写一次即创建」蒙混）。
   */
  updateFeed(feedId: string, intent: FeedIntent): Promise<void>
  cursor(feedId: string): CursorRecord | undefined
  saveCursor(feedId: string, record: CursorRecord): Promise<void>
  /**
   * **退订：一次变更**——订阅项（config.json）+ 该源全部条目 + 游标，都由这个方法完成。
   *
   * 为什么不能只删源记录（2026-11-14 收口，见 docs/adr/0002-unsubscribe-is-one-change.md）：
   * 订阅的真相在 config.json，库内没有 feeds 表，所以「删订阅」在库层面没有任何级联可依赖。
   * 让调用方自己拼（listItems → 逐条 deleteItem → 删源）等于 N+1 个独立事务 + 一次跨介质写，
   * 中途失败会把「一半条目没了、源还在」留给用户。实测（隔离副本，2026-11-14）：
   * 20 条删掉 4 条、星标 2→1，下一轮刷新把这 4 条当新条目写回，已读态与星标永久丢失。
   *
   * 顺序固定为「**先写 config，再在一个事务里删 items 与 cursors**」：跨介质没有共同回滚，
   * 只能选失败形态——这个顺序下最坏是留下看不见的孤儿条目（访问期挡板挡住、装载时报告）；
   * 反过来则是用户可见的数据丢失。
   *
   * 子表（texts / item_tags / reading_progress）由 ON DELETE CASCADE 带走。
   * 返回真正删掉的条目数，供调用方如实汇报。
   */
  deleteSubscription(feedId: string): Promise<{ items: number }>
  /** 单条读取（标记已读要读改写，不能覆盖其它字段） */
  item(itemId: string): ItemRecord | undefined
  saveItem(itemId: string, record: ItemRecord): Promise<void>
  /**
   * **原子读改写**：`fn` 在写入槽位执行，看到的是**当时的**记录 —— 并发写不会互相覆盖。
   *
   * 为什么必须有它（2026-10-10 用户实测的已读丢失）：`saveItem(id, rebuildItem(抓取前的快照, …))`
   * 这种「先取快照 → await 网络 → 整体写回」的写法，会把窗口期内别人写进去的字段（如 readAt）抹掉。
   * 存储域本来就提供这个语义（KvTable.update：fn 看到队列槽位上的当前值，并发更新不会交错），
   * 这里只是把它透出来，让「合并进当前记录」成为唯一可行的写法。
   *
   * 记录不存在时按存储域的语义拒绝（missing-key）—— 调用方应先确认条目在，
   * 不要用「写一次就等于创建」蒙混过去。
   */
  updateItem(itemId: string, fn: (current: ItemRecord) => ItemRecord): Promise<void>
  deleteItem(itemId: string): Promise<void>
  listItems(feedId: string): Array<[string, ItemRecord]>
  /**
   * 全部条目。**只留给「确实需要整表」的调用方**：Task 5 之后 buildOverview / accountOf /
   * cleanup 三条热路径都不再走它（它们各有 SQL 侧的取数方法，见下三条）。
   *
   * ⚠️ 它会把**每份正文都解出来**留在内存里（实测 10 万条 × 8.8 KB ⇒ 堆峰值 1865 MB），
   * 所以常驻路径一律不许走它；见下面 listArticleCacheEntries 的同类替代。
   */
  allItems(): Array<[string, ItemRecord]>
  /**
   * 全库正文缓存的**清算原料**：每条带缓存的条目给 `{ id, chars, fetchedAt }`。
   *
   * 为什么单独一条而不是让调用方走 allItems()（2026-10-11 任务 9 的实测）：
   * `实测` 10 万条、每条 8.8 KB 正文时，`allItems()` 把每份正文都解出来留在内存里 ——
   * 堆峰值 **1865 MB**、RSS 峰值 **3173 MB**，而 spec §9.3 的验收线是常驻内存 ≤ 300 MB（超 6.2 倍）。
   * 而全局预算这条判定**只需要 id + 字符数 + 抓取时间**，正文一个字节都用不上：
   * 本方法只把这三样读出来，让「按需读行」在每轮闸门上继续成立。
   *
   * `chars` 与 `retention.articleCharsOf` **同口径**（blocks 里 text / items 的字符数之和；
   * 库里只存 blocks 形态），是该口径的第二处实现 —— 对账用例在 tests/store-sqlite.test.mjs
   * （与 listCleanupCandidates 的 articleChars 在同一夹具上逐条相等）。
   */
  listArticleCacheEntries(): ArticleEntry[]
  /**
   * 每源未读账目（键域 = 调用方传进来的 feeds 表）。
   *
   * **为什么要有它**（Task 5，spec §3.1 的扫描族归零）：未读账原先由调用方把整张 items 表物化到
   * JS 再数一遍 —— 10 万行下「点一次星标」就是一次全表遍历。存储侧聚合（自持实现是
   * `GROUP BY feed_id`）把它降到毫秒级。
   *
   * **未读判据的定义处是 unread.ts 的 isUnread**（记录侧 `readAt === undefined`）。自持实现为了
   * 不物化 10 万行，在 SQL 里写作 `read_at IS NULL` —— 那是**同一判据的第二实现，不是第二口径**；
   * 「两者确实等价」由 `tests/store-sqlite.test.mjs` 的对账用例钉住
   * （「unreadPerFeed：与 unread.ts 的唯一口径在同一夹具上逐键相等」，同一夹具上逐键比对
   * SQL 结果与 countUnreadPerFeed）。**改判据时两处都要改。**
   *
   * **只保证「传进来的键都有值」，不保证「只有传进来的键」**：自持实现的 SQL 按全表聚合，
   * 已退订源的残留条目也会被数进去（只有拿到 feeds 表的人才做得准键域判定）。调用方一律
   * 「先按 feeds 表铺 0、再用有值的覆盖」—— unread.ts 的 countUnreadPerFeed 同此约定。
   *
   * `window`（R1 02）：可选显示窗（半开区间）。判据与 listRecent **共用同一段**
   * （`publishedAt` 非空 + `recency` 半开区间），只在未读判据之后生效；无日期未读永不计入窗内账。
   * 缺省 = 全量（旧行为逐字不变）。三份实现同判据由 contracts 用例逐键对账。
   */
  unreadPerFeed(feedIds: readonly string[], window?: DisplayWindowBounds): Record<string, number>
  /**
   * 未读三联拆分（R1 04）：`today` = `publishedAt >= todayFrom`、`earlier` = 更早、
   * `noDate` = 没有发布日期的未读。只数未读，**与显示窗无关**（窗口只影响 unreadPerFeed）。
   *
   * 时间输入只有 `todayFrom` 一个（读者本地「今天」的起点）：没有「今天终点」，所以时间戳在
   * 未来的未读算进 `today`，换取 `today + earlier + noDate` **恒等于**全量未读（spec 决策 16）。
   *
   * 键域与 `unreadPerFeed` 相同：`feedIds` 是 feeds 表的键，残留的已退订源条目照 SQL 会被数到，
   * 但实现必须按传进来的键收窄 —— 否则三分之和会大于账目总数，顶栏「共 X 条未读 · 今天 N …」
   * 的守恒式当场破掉。三份实现同判据由 contracts 用例钉住（三数之和 = unreadPerFeed 之和）。
   */
  unreadSplit(feedIds: readonly string[], todayFrom: string): UnreadSplit
  /**
   * 跨源最近的 limit 条（`recency` 降序 + id 升序 —— 与 allItems 同一套排序键，见 cursor.ts 的
   * recencyOf；缺发布时间的条目按抓取时间归位）。
   *
   * **为什么不是「取回全表再 slice」**：10 万行下「取 300 条」的代价是物化 10 万条。
   * 自持实现把排序键与上限都交给 SQL（走 i2 索引），limit ≤ 0 一律空列表
   * （**不能下传 -1**：SQLite 把 LIMIT -1 当「无上限」，那等于把整表读回来）。
   *
   * **可选游标 = keyset 分页**（Ruling P-7：扩展本方法而不是另立一个并列方法）。给了 `cursor`
   * 就只返回**严格排在它之后**的那批（`recency < ? OR (recency = ? AND id > ?)`）。
   *
   * ⚠️ 谓词**不许**写成行值比较 `(recency, id) < (?, ?)`：它按字典序展开成
   * `recency < r0 OR (recency = r0 AND id < id0)`，而同 recency 内我们要的是 `id > id0`
   * —— 方向反了（spec §10.3 `实测`：6 行每页 2 条时返回 `a d e f`，正确是 `c d e f`）。
   *
   * `feedIds`：可选的来源范围（文件夹浏览用）。**筛选必须发生在取数/分页之前**，
   * 否则旧跨源首页之外的成员条目会被截断窗口挡掉（M2 03 的硬要求）。
   * 传空数组 = 空结果，绝不回落成「无范围」。
   *
   * `window`：可选的显示窗（半开区间，ADR-0005）。判据只认 `publishedAt`（`inDisplayWindow`），
   * 没有发布日期的条目永不进窗；与 `feedIds` / `tagId` 正交，三者都在限页之前生效。
   */
  listRecent(
    limit: number,
    cursor?: Cursor,
    feedIds?: readonly string[],
    tagId?: string,
    window?: DisplayWindowBounds,
  ): Array<[string, ItemRecord]>
  /**
   * 显式清理的候选行（Task 5；原先由调用方 allItems() 全表物化后再筛）。
   *
   * **判据的唯一裁决者是 `retention.ts` 的 `selectCleanup`**；本方法只负责「把可能要删的行捞出来」。
   * 契约是一条**包含关系**：
   *   · 候选集 **⊇** `selectCleanup` 的判定集（少取 = 少清，可接受；不许漏掉真该删的）；
   *   · 候选行必须携带**真实**的 `read / starred / kept` 与 `recency`，**不许按谓词回填**
   *     （回填会让判据看不见真实状态，2026-11-14 的隔离实验实测过这条路径）。
   * 调用方的最终删除集 = `selectCleanup(候选)`（`endpoints.ts` 的 `cleanup` 就这么做）。
   * 自持实现因此只筛「已读 + 够旧」两项成本条件，星标与保持未读交给判据 —— 见
   * `store-sqlite.ts` 的 `SELECT_CLEANUP_ROWS` 注释。
   */
  listCleanupCandidates(cutoffIso: string): CleanupCandidate[]
  /**
   * 全部订阅源（key 即归一化后的 URL）——订阅源以存储域为准，Config 只是种子。
   *
   * 顺序 = config.json 的 `feedOrder` 派生（src/feed-order.ts）：已列出的按数组序、未列出的按
   * `feeds` 键序追加。三份实现必须回同一个顺序 —— 替身比生产宽松时，用它测出来的绿不算数。
   */
  listFeeds(): Array<[string, FeedRecord]>
  /**
   * 写入订阅源的显式顺序（R3 02）：请求里的 id 归一（去重、丢未知）后 + 其余按**当前有效顺序**
   * 补在末尾，落盘**完整**一份（见 src/feed-order.ts 的 reorderFeedOrder）。
   *
   * 归一后一个 id 都不剩（空数组 / 全是未知 id）⇒ **不写盘**，回当前顺序 —— 什么都没点名不该
   * 把「没排过」物化成「排过」。返回的是**写完重读派生**的有效顺序（与 writeFolders 同一条规矩：
   * 回包是媒介上的实际状态，不是内存里的预期值）。
   */
  reorderFeeds(ids: readonly string[]): Promise<string[]>
  /**
   * 文件夹目录（显式空目录 + 当前非空成员分组），成员按 config.json 的订阅顺序。
   *
   * 目录的**唯一真相是 config.json 的 `folders` 字段**（与订阅同住一份文件）：
   * 只从 `feed.folder` 派生的话，空文件夹活不过一次重启。旧配置没有该字段时，
   * 读取路径会从现有订阅派生 —— 这条规则在 src/storage/config-file.ts 一处实现。
   */
  listFolders(): FolderView[]
  /** 创建文件夹（只改目录）。名称校验与冲突判断在 src/folders.ts。 */
  createFolder(name: string): Promise<FolderView[]>
  /** 改名：目录与所有成员归属同一次原子写盘；目标是已有名称时拒绝（同名除外）。 */
  renameFolder(from: string, to: string): Promise<FolderView[]>
  /** 删除文件夹：只解除分类，**不退订、不删条目**。返回解除分类的订阅数。 */
  deleteFolder(name: string): Promise<{ folders: FolderView[]; detached: number }>
  /** 移动订阅；`undefined` = 移到未分类（清除 feed.folder）。目标不存在明确失败。 */
  moveFeedToFolder(feedId: string, folder: string | undefined): Promise<FolderView[]>
  /** 标签目录（含 0 篇文章的空标签，按创建时间稳定排序）。 */
  listTags(): TagView[]
  /** 创建标签；名称 trim 后唯一，重复名称抛 TagError('conflict')。 */
  createTag(name: string): Promise<TagRecord>
  /** 改名只改 name；id 与所有文章关联保持不变。 */
  renameTag(id: string, name: string): Promise<TagRecord>
  /** 删除标签：只删标签与关联，文章、阅读状态不动。 */
  deleteTag(id: string): Promise<void>
  /** 某篇文章的标签（用于 06 的列表/正文编辑入口）。 */
  itemTags(itemId: string): TagView[]
  /** 批量读取文章标签 id（列表/搜索页每行一次查询，不能逐条 N+1）。 */
  tagIdsForItems(itemIds: readonly string[]): Record<string, string[]>
  /** 幂等覆盖某篇文章的标签集合；空数组 = 清空。任一 id 不存在则整次失败。 */
  setItemTags(itemId: string, tagIds: readonly string[]): Promise<TagView[]>
  /**
   * 身份合并用：把 keeper 的条目记录与 loser 的标签关联**在同一事务**里落盘，再删除 loser。
   * 分两次写会让「删 loser 的级联」吞掉它身上的标签（M2 05 的硬要求）。
   */
  mergeItems(keeperId: string, loserIds: readonly string[], record: ItemRecord): Promise<void>
  /**
   * 读上次记住的视图偏好（两列布局任务 7）。
   *
   * 返回的**保证是可信形状**（读侧一律过 sanitizeViewPreferences）：媒介里有坏值时诚实回落默认，
   * 而不是把垃圾透给调用方去兜 —— 兜底散在调用方迟早漏一处。
   * 源是否还在订由这里判断（它手上有 feeds 表）：已退订的源回落虚拟视图，不抛错。
   */
  viewPreferences(): ViewPreferences
  /** 写回视图偏好。传进来的值先过一遍形状校验才落库。 */
  saveViewPreferences(preferences: unknown): Promise<ViewPreferences>

  /**
   * 读某条的阅读进度（M5 02）。**内容标识对不上就当没有**：正文变了，旧位置指向的不是同一段文字。
   *
   * 判据放在存储侧而不是调用方：两个实现（SQL 版与内存版）都得给同一个答案，
   * 而「版本相等」这件事只该有**一处**写法。
   */
  readingProgress(itemId: string, contentVersion: string): { ratio: number } | undefined
  /**
   * 记一次阅读进度。ratio 由实现夹到 [0,1]（shared.ts 的 clampReadingRatio）。
   * 条目不存在则拒绝 —— 与 updateItem 同一条纪律：写一次不等于创建。
   */
  saveReadingProgress(itemId: string, contentVersion: string, ratio: number): Promise<void>
  /** 清掉某条的阅读进度（正文缓存淘汰时调；条目整体删除由 deleteItem 一并处理）。幂等。 */
  clearReadingProgress(itemId: string): Promise<void>

  /**
   * 按「归一化链接键」批量取候选行（M5 03 的跨源重复提示）。
   *
   * 键由调用方用 duplicates.ts 的 linkKeyOf 算好；实现只负责按 key 取行，
   * **不自己再归一化一遍**（否则同一个规则会有两份写法）。
   */
  itemsByLinkKeys(keys: readonly string[]): DuplicateRow[]

  /**
   * 按范围/窗口/条件直查未读条目 id（ADR-0008 / 零迁移性能优化）。
   *
   * 只读 items 列、不关联 texts，避免范围标读与 dryRun 在大库下分页物化整表正文。
   * 传空 `feedIds` 数组 = 空结果，绝不回落成全库。
   */
  selectUnreadIdsForScope(filter: {
    readonly feedIds?: readonly string[]
    readonly tagId?: string
    readonly window?: DisplayWindowBounds
    readonly before?: string
    readonly skipKept?: boolean
    readonly starred?: boolean
  }): string[]

  /**
   * 单事务批量标已读（不碰 texts 表、跳过已读行、同步清 keptUnread）。
   * 返回本次真正改为已读的 id 列表，供撤销条与 changed 计数使用。
   */
  markItemsRead(
    itemIds: readonly string[],
    readAt: string,
    options?: { readonly skipKept?: boolean; readonly before?: string },
  ): Promise<string[]>

  /**
   * 单事务批量撤销已读（不碰 texts 表、跳过本就未读的行）。
   * 返回本次真正改为未读的条数。
   */
  unmarkItemsRead(itemIds: readonly string[]): Promise<number>

  /**
   * 单事务批量删除条目（子表由 FK CASCADE 清理）。
   * 返回实际删除的条数。
   */
  deleteItems(itemIds: readonly string[]): Promise<number>
}
