/**
 * SQLite 版 ReaderStore（Task 3）：窄接口一字不改，只换实现。
 *
 * **为什么必须有它**：旧的存储域方案（已退役）是「整份进内存 + 每次写整份重写」的模型 —— 一源 500 条标已读要 4312 ms（实测，Task 1 基线），
 * 因为 500 次 `saveItem` 就是 500 次整份 JSON 重写。本文件把同一个接口落到 `node:sqlite` 上，
 * 所以 `refresh.ts` / `endpoints.ts` 的编排一行都不用改。
 *
 * **落点分两处，按 spec §4.1**：条目 / 正文 / 去重窗口进 `rss.db`（这里）；订阅映射与视图偏好
 * 留在 `config.json` —— 它是用户订阅的**唯一**可备份副本（spec §9.2），而条目与正文可再生。
 * 所以 `saveFeed` / `listFeeds` / `viewPreferences` 读写的都是同一份文件：两处各存一份订阅
 * 迟早会分家，而那正是「备份里少了一半源」这类问题的来源。
 *
 * **只 import `src/store.ts` 的类型**：它现在是纯契约（候选 5 退役了旧存储域适配器），
 * `import type` 编译后整行消失（可核 `lib/store-sqlite.js`），接口仍由 tsc 在本文件内**结构比对**。
 *
 * **行与正文同生同死**：正文进 `texts` 表（spec §11.2），每次写入都在**一个事务**里先写 items
 * 行、再写正文行 —— 「行在、正文没在」这种半写状态在这条路径上不可能出现。
 *
 * @param db 已 `openDatabase` 且 `migrateSchema` 过的库。没建表会被当场拒绝（见下方版本握手）：
 *   顺序颠倒若延迟到第一次写入才炸，症状是「插件装载成功、第一条订阅却存不进去」。
 * @param configPath `config.json` 的落点。订阅映射与视图偏好同在那一份文件里。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite'
import {
  cursorRecordSchema,
  feedRecordSchema,
  itemRecordSchema,
  tagRecordSchema,
  type ArticleRecord,
  type CursorRecord,
  type FeedRecord,
  type ItemRecord,
  type TagRecord,
} from './domain.js'
import { readConfigFile, updateConfigFile, type ReaderConfigFile } from './storage/config-file.js'
// 表格的行列摊平：与 articleCharsOf / 搜索投影共用一份实现（article-text.ts 零 node 依赖）
import { tableToText } from './article-text.js'
// 作者归一化：读侧与 refresh 入口、搜索 worker 共用同一个零依赖叶子（R12 决策 3）。
// store 不许自己再写一份 trim/判空 —— 那会让「有没有作者」出现第二种答案。
import { normalizeAuthor } from './author.js'
import { SCHEMA_VERSION } from './storage/db.js'
import { clampReadingRatio, type TagView } from './shared.js'
import { sanitizeViewPreferences } from './preferences.js'
import type { Cursor } from './cursor.js'
import type { DisplayWindowBounds } from './display-window.js'
import { linkKeyOf, type DuplicateRow } from './duplicates.js'
import type { CleanupCandidate, ReaderStore } from './store.js'
import type { ArticleEntry } from './retention.js'
import { applyFeedIntent, type FeedIntent } from './feed-intent.js'
import { addFolder, deleteFolder, folderViews, moveFeedToFolder, renameFolder } from './folders.js'
import { deriveFeedOrder, orderedFeedEntries, reorderFeedOrder, withoutFeedOrder } from './feed-order.js'
import { normalizeTagIds, normalizeTagName, requireTagId, TagError } from './tags.js'

/** 事务里的保存点名。写成常量即可：db 是单连接，嵌套只发生在同一个连接上。 */
const SAVEPOINT = 'rss_store_write'

/** 行里的一个值 → 必填文本。类型不合就响亮抛错：`String(null)` 会静默得到 'null' 这种假数据。 */
function requiredText(value: SQLOutputValue, column: string): string {
  if (typeof value !== 'string') {
    throw new Error('订阅库里 ' + column + ' 的值是 ' + describe(value) + '，不是文本：库被外部改动过？')
  }
  return value
}

/** 行里的一个值 → 可选文本；SQL 的 NULL 与「记录里没这个字段」在这里合流成 undefined。 */
function optionalText(value: SQLOutputValue, column: string): string | undefined {
  if (value === null) return undefined
  if (typeof value !== 'string') {
    throw new Error('订阅库里 ' + column + ' 的值是 ' + describe(value) + '，不是文本：库被外部改动过？')
  }
  return value
}

function optionalNumber(value: SQLOutputValue, column: string): number | undefined {
  if (value === null) return undefined
  if (typeof value !== 'number') {
    throw new Error('订阅库里 ' + column + ' 的值是 ' + describe(value) + '，不是数字：库被外部改动过？')
  }
  return value
}

/** 行里的一个值 → 必填数字（NOT NULL 列读不到数字 ⇒ 库被外部改动过，响亮抛错）。 */
function requiredNumber(value: SQLOutputValue, column: string): number {
  if (typeof value !== 'number') {
    throw new Error('订阅库里 ' + column + ' 的值是 ' + describe(value) + '，不是数字：库被外部改动过？')
  }
  return value
}

/**
 * 行里的一个值 → 布尔。
 *
 * 只认 0 / 1：SQLite 没有布尔类型，而「读到一个 2 就当成 false」是**静默**的错误答案
 * （星标看起来丢了、条目看起来已读）。整数列由本模块独占写入，所以非 0/1 只可能是外部改动。
 */
function booleanAt(value: SQLOutputValue, column: string): boolean {
  if (value === 1) return true
  if (value === 0) return false
  throw new Error('订阅库里 ' + column + ' 的值是 ' + describe(value) + '，不是 0/1：库被外部改动过？')
}

/** 错误消息里的人话描述。刻意不用 JSON.stringify：它在 bigint 上会抛，把诊断本身变成异常。 */
function describe(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return 'array'
  if (ArrayBuffer.isView(value)) return 'bytes'
  return typeof value
}

/** 可选布尔 → 列值（true=1 / false=0 / 缺席=NULL）。三个状态都要能表达，缺一不可。 */
const optionalFlag = (value: boolean | undefined): number | null =>
  value === undefined ? null : (value ? 1 : 0)

/**
 * 读路径的 select：一次带出 items 行与它的正文行（LEFT JOIN，没有正文就是 NULL 列）。
 *
 * 排序键用 `i.recency`（生成列 = COALESCE(published_at, fetched_at)，见 storage/db.ts 的 DDL），
 * 而**不是** `i.published_at`：publishedAt 是可选字段，直接对 published_at 排序会让缺发布时间的
 * 条目落进 SQL 的 NULL 段（SQLite 中 NULL 最小），列表顺序与迁移前不一致（Review Focus 2）。
 */
const ITEM_SELECT = `
  SELECT i.id                   AS id,
         i.feed_id              AS feed_id,
         i.title                AS title,
         i.link                 AS link,
         i.published_at         AS published_at,
         i.fetched_at           AS fetched_at,
         i.summary              AS summary,
         i.author               AS author,
         i.read_at              AS read_at,
         i.starred              AS starred,
         i.kept_unread          AS kept_unread,
         i.article_failure      AS article_failure,
         t.body                 AS article_body,
         t.revision             AS article_revision,
         t.frameable            AS article_frameable,
         t.title                AS article_title,
         t.fetched_at           AS article_fetched_at
  FROM items i
  LEFT JOIN texts t ON t.item_id = i.id`

/** 排序：recency 降序 + id 升序（src/endpoints.ts:80-83 的原语义，逐字一致）。 */
const ITEM_ORDER = ' ORDER BY i.recency DESC, i.id ASC'

const SELECT_ITEM = ITEM_SELECT + ' WHERE i.id = ?'
/** 存在性点查：避免只为判断条目在不在就 LEFT JOIN texts 并搬运正文。 */
const SELECT_ITEM_EXISTS = 'SELECT 1 AS hit FROM items WHERE id = ?'
const SELECT_ITEM_BY_FEED = ITEM_SELECT + ' WHERE i.feed_id = ?' + ITEM_ORDER
const SELECT_ALL_ITEMS = ITEM_SELECT + ITEM_ORDER

/**
 * 续页（keyset 分页，Task 6）：**严格排在游标之后**的那批。三个范围变体（无范围 / 按源 /
 * 按标签）都拼这**一个**片段 —— 续页关系只有一处（ADR-0004 决定 4）。
 *
 * ⚠️ 谓词**必须**写成 `recency < ? OR (recency = ? AND id > ?)`，**不许**用行值比较
 * `(i.recency, i.id) < (?, ?)`：SQLite 把行值比较按字典序展开成
 * `recency < r0 OR (recency = r0 AND id < id0)`，而同 recency 内我们需要的是 `id > id0`
 * —— 方向反了。`实测`（spec §10.3）：6 行每页 2 条时行值形式返回 `a d e f`
 * （`a` 重复、`c` 漏掉），OR 形式返回 `c d e f`（正确）。而 recency 打平是**常态**：
 * 同一轮抓取的条目共享 fetchedAt。
 *
 * 计划是 `SCAN items USING COVERING INDEX i2`（**不是** SEARCH）：OR 让 SQLite 放弃索引定位，
 * 退化为沿覆盖索引顺序扫描 + LIMIT 提前终止 ⇒ O(页深)。代价被「覆盖索引、无需回表、
 * 取满即停」压到毫秒级（`实测`：10 万行翻底 334 页共 493 ms，零重复零遗漏）。若日后把页大小
 * 从 300 调到 3000，末页成本按比例放大，届时要重测（spec §10.3）。
 *
 * JS 侧的同一份谓词是 `src/item-page.ts` 的 `afterCursor`（两份适配器共用）。
 */
const AFTER_CURSOR = '(i.recency <= ? AND (i.recency < ? OR (i.recency = ? AND i.id > ?)))'

/**
 * 显示窗（ADR-0005 决定 4）：**SQL 侧唯一的窗口片段**，六个范围/续页变体与每源未读聚合
 * （R1 02 的 unreadPerFeedSql）共用。
 *
 * 为什么写成 `published_at IS NOT NULL AND recency >= ? AND recency < ?` 而不是直接比
 * `published_at`：对非空行，`recency`（= COALESCE(published_at, fetched_at)）与 `published_at`
 * 相等，于是窗口条件可以继续走 `i2(recency DESC, id ASC)` 的范围扫描；而 `IS NOT NULL` 这一半
 * **不能省** —— 没有发布日期的条目会退到 fetched_at，刚抓到的老文章就会被算成「今天」
 * （ADR-0005 的背景一节）。半开区间：等于 `from` 的在窗内、等于 `to` 的不在。
 */
const WINDOW_FILTER = '(i.published_at IS NOT NULL AND i.recency >= ? AND i.recency < ?)'

/** 源范围（文件夹浏览）：`json_each` 只绑**一个**参数，避免 IN (?,?,…) 撞参数上限。 */
const IN_FEEDS = 'i.feed_id IN (SELECT value FROM json_each(?))'

/** 标签范围：标签 id 稳定，改名不换范围。 */
const BY_TAG = 'i.id IN (SELECT item_id FROM item_tags WHERE tag_id = ?)'

/**
 * 六个范围/续页变体的**唯一装配处**：条件片段按「范围 → 续页 → 窗口」定序用 AND 连接。
 *
 * 为什么装配而不是手写 12 条完整语句：窗口子句只要有一处被抄成 `published_at >= ?`（漏掉
 * `IS NOT NULL` 或方向反了），它就会成为第二份判据 —— 而它只在「无日期 + 抓取时间落在窗内」
 * 这种截面才显形。片段常量 + 一处装配让「加窗口」不可能改错其中一两个变体。
 *
 * LIMIT 走绑定参数：调用方传负数时**在 JS 侧短路成空列表**（store.ts 的契约），
 * 绝不能下传 —— SQLite 把 `LIMIT -1` 当「无上限」，那正好把整表读回来。
 * 排序键与 ITEM_ORDER 逐字相同，所以无窗口时执行计划仍是 i2 索引上的有界扫描，
 * 而不是「读回 10 万行再 slice(0, 300)」（窗口版是否仍走 i2 由 05 票的 EXPLAIN 证据回答）。
 */
function recentSql(conditions: readonly string[]): string {
  return ITEM_SELECT
    + (conditions.length === 0 ? '' : ' WHERE ' + conditions.join(' AND '))
    + ITEM_ORDER + ' LIMIT ?'
}

/**
 * 「一页 + 续页边界 + (范围, 窗口, 上限) → 语句与绑定参数」。
 *
 * 参数顺序与 `recentSql` 的条件顺序严格同源（先范围、后续页、再窗口、最后 LIMIT），
 * 所以不存在「SQL 片段按一个顺序拼、参数按另一个顺序绑」的错位。
 */
function recentQuery(
  scope: { readonly feedIdsJson?: string; readonly tagId?: string },
  cursor: Cursor | undefined,
  window: DisplayWindowBounds | undefined,
  limit: number,
): { readonly text: string; readonly args: Array<string | number> } {
  const conditions: string[] = []
  const args: Array<string | number> = []
  if (scope.tagId !== undefined) {
    conditions.push(BY_TAG)
    args.push(scope.tagId)
  }
  if (scope.feedIdsJson !== undefined) {
    conditions.push(IN_FEEDS)
    args.push(scope.feedIdsJson)
  }
  if (cursor !== undefined) {
    conditions.push(AFTER_CURSOR)
    args.push(cursor.recency, cursor.recency, cursor.recency, cursor.id)
  }
  if (window !== undefined) {
    conditions.push(WINDOW_FILTER)
    args.push(window.from, window.to)
  }
  args.push(limit)
  return { text: recentSql(conditions), args }
}

// ── 标签（M2 05）────────────────────────────────────────────────────────
const TAG_VIEWS = `SELECT t.id AS id, t.name AS name, t.created_at AS created_at,
  COUNT(it.item_id) AS item_count
  FROM tags t LEFT JOIN item_tags it ON it.tag_id = t.id
  GROUP BY t.id ORDER BY t.created_at ASC, t.id ASC`
const ITEM_TAG_VIEWS = `SELECT t.id AS id, t.name AS name, t.created_at AS created_at
  FROM item_tags it JOIN tags t ON t.id = it.tag_id
  WHERE it.item_id = ? ORDER BY t.created_at ASC, t.id ASC`
const TAG_BY_ID = 'SELECT id, name, created_at FROM tags WHERE id = ?'
const INSERT_TAG = 'INSERT INTO tags (id, name, created_at) VALUES (?, ?, ?)'
const UPDATE_TAG_NAME = 'UPDATE tags SET name = ? WHERE id = ?'
/** 视图偏好的「标签还在不在」判据（失效 ⇔ 回落虚拟视图，与已退订的源同一条）。 */
const SELECT_TAG_EXISTS = 'SELECT 1 AS hit FROM tags WHERE id = ?'
const DELETE_TAG_LINKS = 'DELETE FROM item_tags WHERE tag_id = ?'
const DELETE_TAG = 'DELETE FROM tags WHERE id = ?'
const DELETE_ITEM_TAGS = 'DELETE FROM item_tags WHERE item_id = ?'
const INSERT_ITEM_TAG = 'INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)'
const TAG_IDS_FOR_ITEMS = `SELECT item_id, tag_id FROM item_tags
  WHERE item_id IN (SELECT value FROM json_each(?)) ORDER BY item_id, tag_id`
// 身份合并：把 loser 的关联复制到 keeper。INSERT OR IGNORE 让两侧同名关联天然去重。
const COPY_ITEM_TAGS = 'INSERT OR IGNORE INTO item_tags (item_id, tag_id) SELECT ?, tag_id FROM item_tags WHERE item_id = ?'

/**
 * 每源未读（Task 5）：`GROUP BY feed_id` + `COUNT(*)`，未读判据 `read_at IS NULL`。
 *
 * `read_at IS NULL` 就是 JS 侧 `readAt === undefined`（unread.ts 的 isUnread）在 SQL 里的说法：
 * 写路径把可选字段一律写成 NULL（见 writeItem），所以这两者是同一件事的两种写法。
 * 只保证「传进来的键都有值」——已退订源的残留条目也会被数进来，键域判定由拿到 feeds 表的
 * 调用方做（见 store.ts 的 unreadPerFeed 契约）。
 *
 * **带窗与全量是同一段 SQL 的两种参数**（R1 02）：窗口片段原样拼 `WINDOW_FILTER` —— 与
 * listRecent 的窗口取数共用那唯一一份常量。不另抄一版 `published_at >= ?`：账目若长出
 * 第二份时间判据，只会在「无日期 + fetchedAt 落在窗内」这种截面与列表对不上。
 * 顺序固定为「先 read_at IS NULL，再窗口」：未读判据在前，窗口只做收窄。
 *
 * `COUNT(*)` 在 node:sqlite 下返回 number（实测；本仓库用不到 2^53 以上的计数）。
 */
const unreadPerFeedSql = (window: DisplayWindowBounds | undefined): string =>
  'SELECT i.feed_id AS feed_id, COUNT(*) AS unread FROM items i WHERE i.read_at IS NULL'
  + (window === undefined ? '' : ' AND ' + WINDOW_FILTER)
  + ' GROUP BY i.feed_id'

/**
 * 未读三联拆分（R1 04）：**一条聚合 SQL** 把三桶数出来，不把行搬进 JS（spec 决策 19）。
 *
 * 判据刻意直接比 `published_at`（不是 recency）：拆分的定义就是「发布时间的构成」，
 * `todayFrom` 只有一个阈值 —— `published_at >= ?` 连未来时间戳一起算进「今天」，
 * 于是 `today + earlier + noDate` 恒等于 `read_at IS NULL` 的总数（spec 决策 16）。
 * 无日期的行绝不参与前两桶（`IS NOT NULL` 两道守卫，`noDate` 单独接住）。
 *
 * 键域必须与 `unreadPerFeed` 是**同一组源**，但两条 SQL 的施加位置不同：`unreadPerFeedSql`
 * 只按 `feed_id` 分组，键域由调用方在 JS 侧按 feeds 表裁（见下面 unreadPerFeed 的「只认传进来的键」）；
 * 拆分是无键的标量聚合，没有可以回 JS 裁剪的行，只能在 SQL 里用 `IN_FEEDS` 先限定。
 * 否则残留的已退订源条目会被数进某一只桶，顶栏「共 X 条未读 · 今天 N …」的守恒式就会差出来。
 */
const unreadSplitSql =
  'SELECT'
  + ' COALESCE(SUM(CASE WHEN i.published_at IS NOT NULL AND i.published_at >= ? THEN 1 ELSE 0 END), 0) AS today,'
  + ' COALESCE(SUM(CASE WHEN i.published_at IS NOT NULL AND i.published_at < ? THEN 1 ELSE 0 END), 0) AS earlier,'
  + ' COALESCE(SUM(CASE WHEN i.published_at IS NULL THEN 1 ELSE 0 END), 0) AS no_date'
  + ' FROM items i WHERE i.read_at IS NULL AND ' + IN_FEEDS

const SELECT_ARTICLE_CACHE_ENTRIES =
  'SELECT i.id AS id, t.body AS body, t.fetched_at AS article_fetched_at'
  + ' FROM items i JOIN texts t ON t.item_id = i.id'

const SELECT_CLEANUP_ROWS = [
  'SELECT i.id AS id, i.read_at AS read_at, i.starred AS starred, i.kept_unread AS kept_unread,'
  + ' i.recency AS recency, i.summary AS summary, t.body AS body'
  + ' FROM items i LEFT JOIN texts t ON t.item_id = i.id'
  + ' WHERE i.read_at IS NOT NULL AND i.recency < ?',
].join('')

/**
 * 写 items 行。用 ON CONFLICT DO UPDATE 而不是 INSERT OR REPLACE。
 *
 * ⚠️ **这条选择在当前结构下是等价变异**（差分实测，2026-10-11）：REPLACE 的语义是「先删旧行
 * 再插新行」，而 texts.item_id 上有 ON DELETE CASCADE，看着会把正文级联删掉 —— 但
 * `writeItem` 在同一次调用、同一个事务里紧接着就调 `writeArticle`，级联删掉的正文行**当场
 * 被写回**。对 9 步操作序列（写带正文 → 覆写不带 → 再写带 → 两次 update → 两次 delete →
 * 另一条 save+update）逐条比对可观测状态（store 读回的记录 + 两表行数）：两种写法的输出
 * **逐字节相同**。按 AGENTS.md「等价变异不入门槛」，门槛里**没有**这一条。
 *
 * 仍然这么写，是因为差值会在将来显形：一旦有人把 `writeArticle` 挪到 `UPSERT_ITEM` **之前**
 * （或让它们分处两个事务），REPLACE 就会把刚写好的正文删掉，而那时没有任何断言会翻红。
 * 「不制造只能在特定语句顺序下才成立的正确性」，代价是一个 ON CONFLICT 子句。
 *
 * kept_unread 刻意**不**保留旧值：本方法（与旧的 items.put 一样）语义是**整条覆盖**，
 * 缺席即「没有保持未读」。改成「同源保留」看着更安全，实际会让 endpoints.ts:364 的
 * 「取消保持未读」（saveItem + 省略该字段）静默失效。需要合并进当前记录的场景一律走 updateItem。
 */
const UPSERT_ITEM = `
  INSERT INTO items (id, feed_id, title, link, link_key, published_at, fetched_at, summary, read_at, starred, kept_unread, article_failure, author)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    feed_id         = excluded.feed_id,
    title           = excluded.title,
    link            = excluded.link,
    link_key        = excluded.link_key,
    published_at    = excluded.published_at,
    fetched_at      = excluded.fetched_at,
    summary         = excluded.summary,
    read_at         = excluded.read_at,
    starred         = excluded.starred,
    kept_unread     = excluded.kept_unread,
    article_failure = excluded.article_failure,
    author          = excluded.author`

/**
 * 写正文行。body 存 article.blocks 的 JSON 文本，另外四列各存 articleRecord 的一个字段
 * （spec §11.2 规定的 body + revision/frameable/title）。
 *
 * ⚠️ article.fetchedAt 在参考 schema 里**没有对应列**，而它是 articleRecord 的必填字段。
 * 这里另加一列 texts.fetched_at 存它，理由与 spec 保留 revision/frameable/title 完全相同：
 * refresh.ts:118 的 record.article?.fetchedAt 是正文缓存淘汰的**排序键**，缺了整表退化成不可判。
 * 另起一列而不是塞进 body，是免得「正文」这个概念出现两种形状。
 */
const UPSERT_TEXT = `
  INSERT INTO texts (item_id, body, revision, frameable, title, fetched_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(item_id) DO UPDATE SET
    body       = excluded.body,
    revision   = excluded.revision,
    frameable  = excluded.frameable,
    title      = excluded.title,
    fetched_at = excluded.fetched_at`

const DELETE_TEXT = 'DELETE FROM texts WHERE item_id = ?'
const DELETE_ITEM = 'DELETE FROM items WHERE id = ?'
const SELECT_CURSOR = 'SELECT * FROM cursors WHERE feed_id = ?'
const UPSERT_CURSOR = `
  INSERT INTO cursors (feed_id, seen, cursor_at) VALUES (?, ?, ?)
  ON CONFLICT(feed_id) DO UPDATE SET seen = excluded.seen, cursor_at = excluded.cursor_at`
/** 退订用：该源的条目数与整源删除（子表由 ON DELETE CASCADE 带走）。 */
const COUNT_ITEMS_BY_FEED = 'SELECT COUNT(*) AS n FROM items WHERE feed_id = ?'
const DELETE_ITEMS_BY_FEED = 'DELETE FROM items WHERE feed_id = ?'
const DELETE_CURSOR = 'DELETE FROM cursors WHERE feed_id = ?'
/** 阅读进度（M5 02）：主键 = 条目 id，一条正文只记一个位置。 */
const SELECT_PROGRESS = 'SELECT version, ratio FROM reading_progress WHERE item_id = ?'
/** 身份合并要连带 updated_at（进度行原样搬给 survivor），所以另取一份完整行。 */
const SELECT_PROGRESS_ROW = 'SELECT version, ratio, updated_at FROM reading_progress WHERE item_id = ?'
const UPSERT_PROGRESS = `
  INSERT INTO reading_progress (item_id, version, ratio, updated_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(item_id) DO UPDATE SET
    version    = excluded.version,
    ratio      = excluded.ratio,
    updated_at = excluded.updated_at`
const DELETE_PROGRESS = 'DELETE FROM reading_progress WHERE item_id = ?'

/** items 行（含 LEFT JOIN 出来的正文列）→ ItemRecord。 */
function toItemRecord(row: Record<string, SQLOutputValue>): ItemRecord {
  const record: Record<string, unknown> = {
    feedId: requiredText(row.feed_id, 'items.feed_id'),
    title: requiredText(row.title, 'items.title'),
    link: requiredText(row.link, 'items.link'),
    fetchedAt: requiredText(row.fetched_at, 'items.fetched_at'),
    starred: booleanAt(row.starred, 'items.starred'),
  }
  // 可选字段一律「有值才落键」：readAt === undefined 就是本仓库对「未读」的定义
  // （unread.ts 的 isUnread）。写一个 undefined 值的键会让 .strict() 的读侧校验
  // 与 isUnread 同时失准 —— 表现是「所有条目看起来都读过了」或反过来。
  const publishedAt = optionalText(row.published_at, 'items.published_at')
  if (publishedAt !== undefined) record.publishedAt = publishedAt
  const summary = optionalText(row.summary, 'items.summary')
  if (summary !== undefined) record.summary = summary
  // 读侧归一化与写入/搜索同源（src/author.ts）：外部改库留下的 '' / 纯空白必须读成「没有作者」，
  // 而不是让空串一路流到列表行（拼接出空段）或 rss_search 的 digest（输出 "" 而不是 null）。
  const author = normalizeAuthor(optionalText(row.author, 'items.author'))
  if (author !== undefined) record.author = author
  const readAt = optionalText(row.read_at, 'items.read_at')
  if (readAt !== undefined) record.readAt = readAt
  const articleFailure = optionalText(row.article_failure, 'items.article_failure')
  if (articleFailure !== undefined) record.articleFailure = articleFailure
  // 0 与 NULL 都表示「没有保持未读」——旧实现里该字段是可选布尔，缺省即未保持
  if (row.kept_unread === 1 || row.kept_unread === 0) {
    if (booleanAt(row.kept_unread, 'items.kept_unread')) record.keptUnread = true
  } else if (row.kept_unread !== null) {
    booleanAt(row.kept_unread, 'items.kept_unread') // 非 0/1/NULL 一律响亮抛错
  }

  if (row.article_body !== null) {
    const article: Record<string, unknown> = {
      fetchedAt: requiredText(row.article_fetched_at, 'texts.fetched_at'),
      // body 就是 blocks 的 JSON 文本；解析失败会抛 —— 那是**响亮**的失败，好过编造空正文
      blocks: JSON.parse(requiredText(row.article_body, 'texts.body')),
    }
    const revision = optionalNumber(row.article_revision, 'texts.revision')
    if (revision !== undefined) article.revision = revision
    const articleTitle = optionalText(row.article_title, 'texts.title')
    if (articleTitle !== undefined) article.title = articleTitle
    if (row.article_frameable !== null) {
      article.frameable = booleanAt(row.article_frameable, 'texts.frameable')
    }
    record.article = article
  }
  // 与 domain.ts 的 rebuildItem 同一先例：按 schema 的字段表逐字段搬运之后，断言「搬出来的
  // 就是 ItemRecord」。不用 as any（本仓库硬约束），而 shape 与 itemRecordSchema 的同名性
  // 由 tests/store-sqlite.test.mjs 的 safeParse 逐条把守。
  return record as ItemRecord
}

/**
 * 正文缓存的字符数 —— 与 src/retention.ts 的 articleCharsOf 同口径（blocks 里 text / items 的
 * 字符数之和）。
 *
 * 为什么不 import articleCharsOf 再套一层：它的入参是**解析后的** articleRecord，而这里手上是
 * texts.body 的 JSON 文本。为了复用它得先解出整份 article（含 blocks 数组）再调它 —— 那正是
 * 「按需读行」要避免的搬运。两处的口径由 tests/store-sqlite.test.mjs 的对账测试钉住
 * （带正文的候选：SQL 侧算出的 articleChars 必须等于 articleCharsOf(记录里的 article)）。
 *
 * body 解析失败**响亮抛错**，不编造 0：那会让「释放了 0 字符」这个数字变成谎话。
 */
function articleCharsFromBody(body: string): number {
  const blocks: unknown = JSON.parse(body)
  if (!Array.isArray(blocks)) {
    throw new Error('订阅库里 texts.body 不是数组：库被外部改动过？值 = ' + describe(blocks))
  }
  let sum = 0
  for (const block of blocks) {
    if (typeof block !== 'object' || block === null) continue
    const fields = block as Record<string, unknown>
    // 表格既没有 text 也没有 items：不单独认它就会把整张表算成 0 字符（大表格不占缓存额度）。
    // 行列摊平复用 article-text.ts 的 tableToText —— 与 articleCharsOf / 搜索投影同一条实现，
    // 不在这里写第二份遍历。
    if (fields['kind'] === 'table') { sum += tableToText(fields).length; continue }
    if (typeof fields['text'] === 'string') { sum += fields['text'].length; continue }
    if (Array.isArray(fields['items'])) {
      for (const item of fields['items']) sum += String(item).length
    }
  }
  return sum
}

/** 候选行 → 释放量原料（正文列缺席即「没有缓存」，与 articleCharsOf(undefined) === 0 同义）。 */
function articleCharsFromRow(row: Record<string, SQLOutputValue>): number {
  const body = row.body
  if (body === null) return 0
  return articleCharsFromBody(requiredText(body, 'texts.body'))
}

/** cursors 行 → CursorRecord。seen 列是 id 窗口的 JSON 文本（spec §2 的漏项表）。 */
function toCursorRecord(row: Record<string, SQLOutputValue>): CursorRecord {
  const record: Record<string, unknown> = {
    seen: JSON.parse(requiredText(row.seen, 'cursors.seen')),
  }
  const cursorAt = optionalText(row.cursor_at, 'cursors.cursor_at')
  if (cursorAt !== undefined) record.cursorAt = cursorAt
  return record as CursorRecord
}

/**
 * 订阅映射的读写全落在这两个小函数上（读侧唯一的形状保证点）。
 *
 * 为什么不缓存整份 config：`saveFeed` 每次都要「读 → 改一处 → 原子写回」，
 * 内存副本一旦过期就会把别的写者（用户的 OPML 导入、另一个面板）刚写的源静默回退掉。
 * 文件很小（200 源量级），重读比一致性便宜。
 */
function readFeeds(configPath: string): Record<string, FeedRecord> {
  return readConfigFile(configPath).feeds
}

/**
 * 整份订阅映射读出来后交 `change` 改，再原子写回；`change` 返回新的整份映射（删源就是删掉一个键）。
 *
 * 读改写本身收在 storage/config-file.ts 的 updateConfigFile（config.json 的唯一生产写口，
 * 每次重读、不缓存）；这里只保留「改哪一部分」的语义。
 */
function writeFeeds(
  configPath: string,
  change: (feeds: Record<string, FeedRecord>) => Record<string, FeedRecord>,
): void {
  // `{ ...current }` 必须带上 folders：只写 feeds 会让目录（尤其空目录）在每次刷新/退订后消失。
  updateConfigFile(configPath, (current) => ({ ...current, feeds: change(current.feeds) }))
}

/** 文件夹变更的统一收尾：回包用**写回的那份**（写前已过同一套校验），不必再读一遍盘。 */
function writeFolders(
  configPath: string,
  change: (current: ReaderConfigFile) => ReaderConfigFile,
): ReturnType<typeof folderViews> {
  return folderViews(updateConfigFile(configPath, change))
}

/**
 * 顺序变更的统一收尾（R3 02）：与 writeFolders 同一条规矩 —— 回包是**写回派生**的有效顺序。
 *
 * 归一后一个 id 都不剩（空数组 / 全是未知 id）时**不写盘**：readConfigFile 只读不写，
 * 这里直接回当前顺序。「什么都没点名」不该把缺省的 feedOrder 物化成显式数组 ——
 * 那会抹掉用户文件里「从没排过」这个事实。
 */
function writeFeedOrder(configPath: string, ids: readonly string[]): string[] {
  const current = readConfigFile(configPath)
  const next = reorderFeedOrder(current.feedOrder, current.feeds, ids)
  if (next === undefined) return deriveFeedOrder(current.feedOrder, current.feeds)
  const written = updateConfigFile(configPath, (latest) => ({ ...latest, feedOrder: next }))
  return deriveFeedOrder(written.feedOrder, written.feeds)
}

/** 行 → TagRecord。列名与 tagRecordSchema 的字段逐字对齐，strict 会把多带的列当场判死。 */
function toTagRecord(row: Record<string, unknown>): TagRecord {
  return tagRecordSchema.parse({
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
  })
}

function toTagView(row: Record<string, unknown>): TagView {
  const tag = toTagRecord(row)
  // 目录查询带 item_count；单篇文章的标签查询不带。缺省不是 0 —— 不能把「没查」伪装成「0 篇」。
  if (row.item_count === undefined) return tag
  if (typeof row.item_count !== 'number') {
    throw new Error('标签列表里的 item_count 不是数字（库被外部改动过？）')
  }
  return { ...tag, itemCount: row.item_count }
}

/** SQLite 的 UNIQUE 冲突只在 tags.name 上可能出现；其余错误原样抛出，不能伪装成输入错误。 */
function isUniqueTagNameError(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed: tags\.name/.test(error.message)
}

export function createSqliteStore(db: DatabaseSync, configPath: string): ReaderStore {
  // 版本握手：store 的每个方法都假定表在。顺序颠倒（先建 store、后 migrateSchema）若不在构造
  // 时就拦下，症状是「插件装载成功、第一次刷新才失败」——那时用户已经白等了一轮网络。
  const onDisk = db.prepare('PRAGMA user_version').get()?.user_version
  if (onDisk !== SCHEMA_VERSION) {
    throw new Error(
      'SQLite 存储没建表或格式版本不对（user_version = ' + describe(onDisk) + '，本版要 ' +
        SCHEMA_VERSION + '）：必须先 openDatabase 再 migrateSchema，最后才 createSqliteStore。',
    )
  }

  /**
   * 语句缓存。SQL 文本都是常量，所以「按文本查表」就是「按用途查缓存」。
   *
   * **刻意懒编译**：不在构造时把所有语句 prepare 一遍。这样「读路径到底发了哪条 SQL」在运行期
   * 是可观测的（tests/store-sqlite.test.mjs 包一层 db.prepare 就能录到），而
   * 「listItems 是不是真的走 WHERE feed_id = ?」正是本任务唯一无法用行为断言的判据。
   */
  const statements = new Map<string, StatementSync>()
  const sql = (text: string): StatementSync => {
    let statement = statements.get(text)
    if (statement === undefined) {
      statement = db.prepare(text)
      statements.set(text, statement)
    }
    return statement
  }

  /**
   * 把一次写包成一个事务。
   *
   * **先看 isTransaction**：db.exec('BEGIN') 在已有事务里会抛
   * 「cannot start a transaction within a transaction」——于是「调用方自己开了事务」
   * （当年 Task 4 的迁移就是单事务批量写）会把一次正常写入变成崩溃。已在事务里就**不提交**：
   * 提交权属于开事务的那个人。
   *
   * **还要 SAVEPOINT**：SQLite 里没有「内层失败不影响外层」这回事 —— 一条写语句失败只中止
   * **当前语句**，外层事务照常活着，于是库里会留下「行写进去了、正文没写」的半截状态。
   * SAVEPOINT 让失败精确回滚到这次写的开头（外层事务与它之前的写都保住）。
   * 回滚也失败时必须与原错误一起抛出：吞掉它等于留下一个说不清的坏库（本仓库禁止空 catch）。
   */
  function runInTransaction(write: () => void): void {
    const nested = db.isTransaction
    if (!nested) db.exec('BEGIN')
    db.exec('SAVEPOINT ' + SAVEPOINT)
    try {
      write()
    } catch (error) {
      try {
        db.exec('ROLLBACK TO ' + SAVEPOINT)
        db.exec('RELEASE ' + SAVEPOINT)
      } catch (rollbackError) {
        let outer = ''
        if (!nested) {
          try {
            db.exec('ROLLBACK')
          } catch (outerError) {
            // 连外层都没回滚掉：三个错误一起带出去，绝不在这里吞掉（禁止空 catch 的硬约束）
            outer = '；外层回滚错误：' + String(outerError)
          }
        }
        throw new Error(
          '写入失败且回滚也失败：' + String(error) + '；回滚错误：' + String(rollbackError) + outer,
          { cause: error },
        )
      }
      if (!nested) db.exec('ROLLBACK')
      throw error
    }
    db.exec('RELEASE ' + SAVEPOINT)
    if (!nested) db.exec('COMMIT')
  }

  /**
   * 写正文行；article 缺席（或没有 blocks）就把正文行删掉。
   *
   * 「没有 blocks」单独判一次：article.blocks 是可选字段，而 texts.body 是 NOT NULL ——
   * 一条只有 fetchedAt 的 articleRecord 没有可存的正文。本仓库**没有任何调用方会造**这种记录
   * （写正文的调用方一律带 blocks；domain.ts 的 normalizeLegacyArticle 是唯一会产生老形状的地方），
   * 所以这里选择「当作没有正文」，而不是编造一个空 blocks 糊过去（禁止编造数据）。
   *
   * ⚠️ **老形态（只有 paragraphs、没有 blocks）一律响亮拒绝**：`itemRecordSchema` 允许它，
   * 但库里的正文列存的是 blocks，写下去只会得到一个「有 items 行、正文行被删掉」的条目 ——
   * 用户重开时正文**静默消失**，而没有任何断言会翻红。转换只有一个口径（domain.ts 的
   * `normalizeLegacyArticle`），本模块不另抄一份。
   * 那个形状只剩「存储域年代的老数据」一种来路，而搬它进来的一次性迁移已下线（老文件已删）——
   * 这条守卫因此是**兼容读的保险**，不再有正常调用方会撞上它。
   */
  function writeArticle(itemId: string, article: ArticleRecord | undefined): void {
    if (article !== undefined && article.blocks === undefined && article.paragraphs !== undefined) {
      throw new Error(
        '拒绝写入老形态的正文缓存（只有 paragraphs、没有 blocks）：条目 ' + itemId + '。' +
          '库里没有存 paragraphs 的列，直写会让正文静默消失。请先过 domain.ts 的 normalizeLegacyArticle，' +
          '再调用 saveItem / updateItem。',
      )
    }
    if (article === undefined || article.blocks === undefined) {
      sql(DELETE_TEXT).run(itemId)
      return
    }
    sql(UPSERT_TEXT).run(
      itemId,
      JSON.stringify(article.blocks),
      article.revision ?? null,
      optionalFlag(article.frameable),
      article.title ?? null,
      article.fetchedAt,
    )
  }

  /** 整条覆盖一行 items + 它的正文。saveItem 与 updateItem 共用，免得两处列映射各写一份。 */
  function writeItem(itemId: string, record: ItemRecord): void {
    sql(UPSERT_ITEM).run(
      itemId,
      record.feedId,
      record.title,
      record.link,
      // link_key 是派生列：规则只在 duplicates.ts 的 linkKeyOf 一处（M5 03 的跨源提示按它批量查）
      linkKeyOf(record.link),
      record.publishedAt ?? null,
      record.fetchedAt,
      record.summary ?? null,
      record.readAt ?? null,
      record.starred ? 1 : 0,
      record.keptUnread === true ? 1 : 0,
      record.articleFailure ?? null,
      record.author ?? null,
    )
    writeArticle(itemId, record.article)
  }

  /** 「这个源还在订吗」——视图偏好的选中态要用它。用 Object.hasOwn 防止 toString/constructor 穿透。 */
  const isKnownFeed = (feedId: string): boolean => Object.hasOwn(readFeeds(configPath), feedId)
  /** 「这个文件夹还在目录里吗」——与 isKnownFeed 同一条：失效的选中态必须回落虚拟视图。 */
  const isKnownFolder = (folder: string): boolean => readConfigFile(configPath).folders?.includes(folder) === true
  /** 「这个标签还在不在」——与上面两条同一条规则（标签删了，记忆里的选中态跟着失效）。 */
  const isKnownTag = (tagId: string): boolean => sql(SELECT_TAG_EXISTS).get(tagId) !== undefined

  /** 单篇文章的标签读取；itemCount 缺省（这条查询没带 count）。 */
  const itemTagViews = (itemId: string): TagView[] => sql(ITEM_TAG_VIEWS).all(itemId).map(toTagView)

  return {
    /**
     * 读一条订阅。**config.json 读不出来时这里抛错**（readConfigFile 的既定语义）：
     * 返回 undefined 在用户眼里就是「这个源不存在了」，而它其实只是一次解析失败。
     */
    feed: (feedId) => {
      const feeds = readFeeds(configPath)
      return Object.hasOwn(feeds, feedId) ? feeds[feedId] : undefined
    },

    saveFeed: async (feedId, record) => {
      // 写侧过一遍形状校验：旧实现靠域设施的 zod 兜底，换实现不该把这个保证丢掉。
      // 认不出的记录若原样进文件，之后每次读都要再兜一次 —— 那就是「存储里攒着垃圾，只是被读侧遮住」。
      const safe = feedRecordSchema.parse(record)
      writeFeeds(configPath, (feeds) => ({ ...feeds, [feedId]: safe }))
    },

    updateFeed: async (feedId, intent) => {
      // 按意图变更（H4）：合并规则在 src/feed-intent.ts 一处；这里只负责「读当前 → 合并 →
      // 形状校验 → 原子写回」。refresh 三种 intent 的前提是源已在（种子先行），缺失即拒绝
      //（与 updateItem 同一条纪律）；**upsert-subscription 例外** —— update-or-insert 名字即语义，
      // addFeed / opmlImport 的新源创建就是它的合法路径。
      writeFeeds(configPath, (feeds) => {
        const current = Object.hasOwn(feeds, feedId) ? feeds[feedId] : undefined
        if (current === undefined && intent.kind !== 'upsert-subscription') {
          throw new Error('updateFeed：源不存在（' + feedId + '）—— 变更的前提是它已在，创建走 saveFeed 或 upsert 意图')
        }
        const next = feedRecordSchema.parse(applyFeedIntent(current, intent))
        return { ...feeds, [feedId]: next }
      })
    },

    cursor: (feedId) => {
      const row = sql(SELECT_CURSOR).get(feedId)
      return row === undefined ? undefined : toCursorRecord(row)
    },

    saveCursor: async (feedId, record) => {
      const safe = cursorRecordSchema.parse(record)
      runInTransaction(() => {
        sql(UPSERT_CURSOR).run(feedId, JSON.stringify(safe.seen), safe.cursorAt ?? null)
      })
    },

    deleteSubscription: async (feedId) => {
      // 顺序：**先写 config（订阅的真相），再在一个事务里删条目与游标**，见 store.ts 的接口注释
      // 与 docs/adr/0002-unsubscribe-is-one-change.md。跨介质没有共同回滚，所以库事务一旦失败
      // 就把订阅**原样写回**（下面的 catch）—— 失败必须等于「什么都没发生」。
      // 不写回的话：退掉最后一个源会让 config 变空、条目还在，下次装载被守卫判成「订阅映射丢了」
      // 直接拒绝启动，比留孤儿更糟（2026-11-14 评审发现）。
      const before = readConfigFile(configPath)
      // 订阅项与顺序是**同一次** config 写（R3 04）：分两次写盘的话，中间失败会留下
      // 「源没了、order 里还挂着它」的半截状态，而读侧为了容忍旧垃圾并不会报错。
      updateConfigFile(configPath, (current) => {
        const feeds = { ...current.feeds }
        delete feeds[feedId]
        const next: ReaderConfigFile = { ...current, feeds }
        // 从未排过顺序（缺省）时不得物化这个键：退订不能把「没排过」改写成「排过」。
        if (current.feedOrder !== undefined) next.feedOrder = withoutFeedOrder(current.feedOrder, feedId)
        return next
      })
      let removed = 0
      try {
        runInTransaction(() => {
          // 计数必须和删除在同一个事务里：先数后删跨出事务，报出去的条数就可能不是真删掉的。
          const row = sql(COUNT_ITEMS_BY_FEED).get(feedId)
          const count = row === undefined ? undefined : row.n
          if (typeof count !== 'number') {
            throw new Error('数不出该源的条目数（返回 ' + JSON.stringify(row) + '）：库被外部改动过？')
          }
          removed = count
          sql(DELETE_ITEMS_BY_FEED).run(feedId)
          sql(DELETE_CURSOR).run(feedId)
        })
      } catch (error) {
        // 写回整份「退订前」的订阅（连同键序）与**整份顺序**：这一次退订就当没发生过。
        // 顺序必须一起回滚（R3 04）：只过滤不回写的话，源会悄悄从用户排好的位置掉到末尾 ——
        // 一次失败的退订把「什么都没发生」变成了「顺序被重排」，用户记住的位置就丢了。
        // 写回也失败（磁盘满 / 权限）才落到「订阅没了、条目还在」，那时两个错误一起抛，别只留一个。
        try {
          updateConfigFile(configPath, (current) => {
            const restored: ReaderConfigFile = { ...current, feeds: before.feeds }
            if (before.feedOrder === undefined) delete restored.feedOrder
            else restored.feedOrder = [...before.feedOrder]
            return restored
          })
        } catch (restoreError) {
          throw new Error('退订失败，且订阅写回也失败：' + String(error) + '；写回错误：' + String(restoreError))
        }
        throw error
      }
      return { items: removed }
    },

    item: (itemId) => {
      const row = sql(SELECT_ITEM).get(itemId)
      return row === undefined ? undefined : toItemRecord(row)
    },

    saveItem: async (itemId, record) => {
      const safe = itemRecordSchema.parse(record)
      runInTransaction(() => {
        writeItem(itemId, safe)
      })
    },

    /**
     * 原子读改写（src/store.ts:21-31 就是这条接口存在的原因）。
     *
     * 读与写必须落在**同一个事务**里：分成两次执行时，「读完到写回」之间插进来的并发写会被整条
     * 覆盖 —— 那正是 2026-10-10 用户实测的「详情页逐篇读，已读状态丢失」。
     * node:sqlite 是本进程内的**同步** API，而 db 是单连接：一个 runInTransaction 期间不可能有
     * 别的 JS 代码插进来，所以「读到的就是写回的基准」始终成立，不需要额外的锁。
     *
     * 缺失键**拒绝**而不是顺手创建：调用方应先确认条目在（src/store.ts:29）。
     */
    updateItem: async (itemId, fn) => {
      runInTransaction(() => {
        const row = sql(SELECT_ITEM).get(itemId)
        if (row === undefined) {
          throw new Error(
            'updateItem 拒绝：条目 ' + itemId + ' 不在库里。本接口的语义是「改一条已有的记录」，' +
              '不负责创建（src/store.ts:29）：调用方要先确认它在，而不是用「写一次就等于创建」蒙混过去。',
          )
        }
        const next = itemRecordSchema.parse(fn(toItemRecord(row)))
        writeItem(itemId, next)
      })
    },

    deleteItem: async (itemId) => {
      // 显式删两表，不把正确性押在 PRAGMA foreign_keys 的默认值上（spec §11.2 的注释同此意）。
      // 幂等：删一个不存在的键不是错误（旧实现同样是 no-op）。
      runInTransaction(() => {
        // item_tags / reading_progress 的外键都带 ON DELETE CASCADE；仍显式删一次，与 texts 同一纪律：
        // 不把用户标签关联与阅读进度的存亡押在某个连接的 PRAGMA 默认值上。
        sql(DELETE_ITEM_TAGS).run(itemId)
        sql(DELETE_TEXT).run(itemId)
        sql(DELETE_PROGRESS).run(itemId)
        sql(DELETE_ITEM).run(itemId)
      })
    },

    /**
     * 跨源重复提示的候选行（M5 03）：**一次 IN 查询**，走 i3 索引。
     *
     * 为什么必须有这条方法（而不是在端点里 allItems() 再筛）：票据明令禁止「每次渲染扫全库」，
     * 而候选可能在别的页、别的源（跨页也要能找到）。分段是 SQLite 变量上限（默认 999）的兜底，
     * 400 一批既安全又不会把语句缓存撑爆。
     */
    itemsByLinkKeys: (keys) => {
      const unique = [...new Set(keys)].filter((key) => key !== '')
      if (unique.length === 0) return []
      const rows: DuplicateRow[] = []
      for (let offset = 0; offset < unique.length; offset += 400) {
        const chunk = unique.slice(offset, offset + 400)
        const statement = 'SELECT id, feed_id, title, link, read_at FROM items WHERE link_key IN ('
          + chunk.map(() => '?').join(',') + ')'
        for (const row of sql(statement).all(...chunk)) {
          const readAt = optionalText(row.read_at, 'items.read_at')
          rows.push({
            id: requiredText(row.id, 'items.id'),
            feedId: requiredText(row.feed_id, 'items.feed_id'),
            title: requiredText(row.title, 'items.title'),
            link: requiredText(row.link, 'items.link'),
            ...(readAt === undefined ? {} : { readAt }),
          })
        }
      }
      return rows
    },

    /**
     * 每源列表。WHERE feed_id = ? 是**扫描族的结构性修复**（spec §3.1）：旧实现遍历整表再在
     * JS 里过滤，200 源 × 10 万行下每轮刷新要 3 × 源数次全表扫描。这里把源条件交给 SQL 走 i1 索引。
     */
    listItems: (feedId) =>
      sql(SELECT_ITEM_BY_FEED).all(feedId).map((row) => {
        const itemId = requiredText(row.id, 'items.id')
        return [itemId, toItemRecord(row)] as [string, ItemRecord]
      }),

    /**
     * 全表读取。**保留无条件读整表是有意的**：accountOf / cleanup / buildOverview 现在都靠它
     * （spec §3.1 的另外三处扫描），Task 5 才把它们换成 SQL 聚合 —— 换掉之前若在这里顺手
     * 「优化」，只会让那三处的口径与 SQL 分家。
     *
     * ⚠️ 常驻/每轮路径不许用它代替 listArticleCacheEntries：它会把每份正文都解出来留在堆里
     * （`实测` 10 万条 × 8.8 KB ⇒ 堆峰值 1865 MB，超 spec §9.3 的 300 MB 验收线 6.2 倍）。
     */
    allItems: () =>
      sql(SELECT_ALL_ITEMS).all().map((row) => {
        const itemId = requiredText(row.id, 'items.id')
        return [itemId, toItemRecord(row)] as [string, ItemRecord]
      }),

    /**
     * 正文缓存闸门的清算原料（Task 9）：每条带缓存的条目只给 { id, chars, fetchedAt }。
     *
     * `chars` 走 articleCharsFromRow —— 与 listCleanupCandidates 的 articleChars、也与
     * retention.ts 的 articleCharsOf **同口径**，三处一致由 tests/store-sqlite.test.mjs 的
     * 对账用例钉住。parse 失败响亮抛出，不编造 0。
     */
    listArticleCacheEntries: () => {
      const entries: ArticleEntry[] = []
      // ⚠️ **必须 iterate()，不许 all()**：`all()` 会把 10 万行正文一次性物化成
      // `实测` 堆峰值 1865 MB（allItems 路径）/ 922 MB（只取 body 这条）——
      // 而 spec §9.3 的验收线是常驻内存 ≤ 300 MB。iterate() 逐行给，堆上同时只有一份 body。
      // `实测` 同夹具（200 源 × 500 条 × 8.8 KB）：堆峰值 **60.4 MB**、耗时 458 ms（验收线 300 MB 内）。
      for (const row of sql(SELECT_ARTICLE_CACHE_ENTRIES).iterate()) {
        entries.push({
          id: requiredText(row.id, 'items.id'),
          chars: articleCharsFromRow(row),
          fetchedAt: requiredText(row.article_fetched_at, 'texts.fetched_at'),
        })
      }
      return entries
    },

    /**
     * 每源未读（Task 5）：**SQL 侧聚合**，不再把整张 items 表物化到 JS 再数一遍。
     *
     * 传进来的键先铺 0，再把 SQL 数出来的覆盖上去 —— 顺序不能反。调用方按 feeds 表铺 0，
     * 而 `GROUP BY feed_id` 只返回**有未读行的**源：直接拿它当账目，未读为 0 的源会从回包里
     * 消失（界面上表现为左栏那一行的角标变成空白）。
     */
    unreadPerFeed: (feedIds, window) => {
      const unread: Record<string, number> = {}
      for (const feedId of feedIds) unread[feedId] = 0
      const args = window === undefined ? [] : [window.from, window.to]
      for (const row of sql(unreadPerFeedSql(window)).all(...args)) {
        const feedId = requiredText(row.feed_id, 'items.feed_id')
        // 只认传进来的键：已退订源的残留条目照样被 SQL 数出来，但账目上没有它的位置
        if (!Object.hasOwn(unread, feedId)) continue
        unread[feedId] = optionalNumber(row.unread, 'COUNT(*)') ?? 0
      }
      return unread
    },

    /**
     * 未读三联拆分（R1 04）：一条聚合 SQL（unreadSplitSql）把 today / earlier / noDate 数出来。
     *
     * 不用先读全表再在 JS 里分桶：标读、星标、保持未读、清理的每一次回包都会算它，10 万行下
     * 那等于每次动作拖一次全表物化（spec §3.1 的扫描族）。聚合走 `i2` 或全表扫都由 SQLite 决定，
     * 05 票才做 EXPLAIN 证据；本轮不预加索引。
     */
    unreadSplit: (feedIds, todayFrom) => {
      const feedsJson = JSON.stringify([...new Set(feedIds)])
      // 参数顺序 = SQL 文本里的占位符顺序：today 阈值、earlier 阈值、feeds 键域。
      const row = sql(unreadSplitSql).get(todayFrom, todayFrom, feedsJson)
      return {
        today: optionalNumber(row?.today ?? null, 'SUM(today)') ?? 0,
        earlier: optionalNumber(row?.earlier ?? null, 'SUM(earlier)') ?? 0,
        noDate: optionalNumber(row?.no_date ?? null, 'SUM(no_date)') ?? 0,
      }
    },

    /**
     * 跨源最近 limit 条（Task 5）：排序键与上限都交给 SQL，走 i2 索引。
     *
     * limit ≤ 0 **在 JS 侧短路**：SQLite 把 `LIMIT -1` 当「无上限」，下传等于把整表读回来 ——
     * 那是静默的性能悬崖（结果看着还挺对）。非整数上限交给 SQLite 响亮报
     * 「datatype mismatch」，不在这里悄悄取整。
     */
    listRecent: (limit, cursor, feedIds, tagId, window) => {
      if (limit <= 0) return []
      // 空范围 = 空结果，绝不回落成「无范围」：空文件夹若走全表会让用户看到别的源。
      if (feedIds !== undefined && feedIds.length === 0) return []
      const scoped = feedIds === undefined
        ? undefined
        : JSON.stringify([...new Set(feedIds)])
      const query = recentQuery(
        { ...(tagId === undefined ? {} : { tagId }), ...(scoped === undefined ? {} : { feedIdsJson: scoped }) },
        cursor,
        window,
        limit,
      )
      const rows = sql(query.text).all(...query.args)
      return rows.map((row) => {
        const itemId = requiredText(row.id, 'items.id')
        return [itemId, toItemRecord(row)] as [string, ItemRecord]
      })
    },

    /**
     * 清理候选（Task 5）：一条 SQL 按判据选出 id，再用**一条**点读把每条的释放量原料补齐。
     *
     * 为什么补齐只读一列：候选常常几千条，而释放量只需要 articleChars + summaryChars。
     * 逐条走 item()（把正文块一起读出来）会在这一步把正文搬进内存 —— 与「按需读行」相反。
     * 正文缓存的字符数与 articleCharsOf **同口径**（blocks 里 text/items 的字符数之和；
     * 库里只存 blocks 形态，parse 失败会被 SQLite/json 响亮抛出，不编造 0）。
     */
    listCleanupCandidates: (cutoffIso) => {
      const candidates: CleanupCandidate[] = []
      // 单条 LEFT JOIN + iterate()：替代 N+1 点查，同时保证堆上同时只持有一行正文 body。
      for (const row of sql(SELECT_CLEANUP_ROWS).iterate(cutoffIso)) {
        candidates.push({
          id: requiredText(row.id, 'items.id'),
          // 三个判据字段**照列读**（不是按谓词回填）：谓词只负责少取点行，
          // 「哪些行该删」由 retention.ts 的 selectCleanup 裁决 —— 判据必须看见真实状态。
          starred: booleanAt(row.starred, 'items.starred'),
          kept: booleanAt(row.kept_unread, 'items.kept_unread'),
          read: row.read_at !== null,
          recency: requiredText(row.recency, 'items.recency'),
          articleChars: articleCharsFromRow(row),
          summaryChars: optionalText(row.summary, 'items.summary')?.length ?? 0,
        })
      }
      return candidates
    },

    /**
     * 全部订阅源。顺序由 config.json 的 `feedOrder` 派生（src/feed-order.ts 一处）：
     * 已列出的按数组序（重复保首次）→ 未列出的按 `feeds` 键序追加 → 未知 id 丢弃。
     * 没排过的旧配置因此仍是键序；而排过的顺序是用户能备份、能手改、能核对的那一份 ——
     * 对象键序只是隐式行为，删源再加会跑到末尾，不能当展示顺序的真相。
     */
    listFeeds: () => {
      const file = readConfigFile(configPath)
      return orderedFeedEntries(file.feedOrder, file.feeds)
    },

    reorderFeeds: async (ids) => writeFeedOrder(configPath, ids),

    /**
     * 文件夹目录。读侧已把「显式目录 ∪ 当前非空分组」并好（src/storage/config-file.ts 一处），
     * 所以这里不再二次派生 —— 两份口径迟早分家。
     */
    listFolders: () => folderViews(readConfigFile(configPath)),

    createFolder: async (name) => writeFolders(configPath, (current) => addFolder(current, name)),

    renameFolder: async (from, to) => writeFolders(configPath, (current) => renameFolder(current, from, to)),

    deleteFolder: async (name) => {
      let detached = 0
      const folders = writeFolders(configPath, (current) => {
        const result = deleteFolder(current, name)
        detached = result.detached
        return result.file
      })
      return { folders, detached }
    },

    moveFeedToFolder: async (feedId, folder) =>
      writeFolders(configPath, (current) => moveFeedToFolder(current, feedId, folder).file),

    listTags: () => sql(TAG_VIEWS).all().map(toTagView),

    createTag: async (name) => {
      const safeName = normalizeTagName(name)
      const tag = { id: randomUUID(), name: safeName, createdAt: new Date().toISOString() }
      try {
        sql(INSERT_TAG).run(tag.id, tag.name, tag.createdAt)
      } catch (error) {
        if (isUniqueTagNameError(error)) throw new TagError('conflict', '标签已存在：' + safeName)
        throw error
      }
      return tagRecordSchema.parse(tag)
    },

    renameTag: async (id, name) => {
      const tagId = requireTagId(id)
      const current = sql(TAG_BY_ID).get(tagId)
      if (current === undefined) throw new TagError('not-found', '标签不存在：' + tagId)
      const safeName = normalizeTagName(name)
      try {
        sql(UPDATE_TAG_NAME).run(safeName, tagId)
      } catch (error) {
        if (isUniqueTagNameError(error)) throw new TagError('conflict', '标签已存在：' + safeName)
        throw error
      }
      return tagRecordSchema.parse({ ...toTagRecord(current), name: safeName })
    },

    deleteTag: async (id) => {
      const tagId = requireTagId(id)
      if (sql(TAG_BY_ID).get(tagId) === undefined) throw new TagError('not-found', '标签不存在：' + tagId)
      runInTransaction(() => {
        sql(DELETE_TAG_LINKS).run(tagId)
        sql(DELETE_TAG).run(tagId)
      })
    },

    itemTags: (itemId) => {
      const target = requireTagId(itemId, '文章 ID')
      if (sql(SELECT_ITEM_EXISTS).get(target) === undefined) throw new TagError('not-found', '文章不存在：' + target)
      return itemTagViews(target)
    },

    tagIdsForItems: (itemIds) => {
      const result: Record<string, string[]> = {}
      for (const itemId of itemIds) result[itemId] = []
      if (itemIds.length === 0) return result
      for (const row of sql(TAG_IDS_FOR_ITEMS).all(JSON.stringify([...new Set(itemIds)]))) {
        const itemId = requiredText(row.item_id, 'item_tags.item_id')
        const tagId = requiredText(row.tag_id, 'item_tags.tag_id')
        if (Object.hasOwn(result, itemId)) result[itemId].push(tagId)
      }
      return result
    },

    setItemTags: async (itemId, tagIds) => {
      const target = requireTagId(itemId, '文章 ID')
      if (sql(SELECT_ITEM_EXISTS).get(target) === undefined) throw new TagError('not-found', '文章不存在：' + target)
      const ids = normalizeTagIds(tagIds)
      // 先把所有 id 验完再开事务：混合有效/无效请求不能留下「前几个已写入」的半截关联。
      for (const tagId of ids) {
        if (sql(TAG_BY_ID).get(tagId) === undefined) throw new TagError('not-found', '标签不存在：' + tagId)
      }
      runInTransaction(() => {
        sql(DELETE_ITEM_TAGS).run(target)
        for (const tagId of ids) sql(INSERT_ITEM_TAG).run(target, tagId)
      })
      return itemTagViews(target)
    },

    mergeItems: async (keeperId, loserIds, record) => {
      const safe = itemRecordSchema.parse(record)
      runInTransaction(() => {
        writeItem(keeperId, safe)
        // 阅读进度（M5 02）：进度行的主键是条目 id，删 loser 会级联删掉它的进度。
        // 合并语义与「正文取更完整的一份」同向：keeper 已有进度就保留（用户最后读的是它），
        // 没有才接住 loser 的 —— 否则「合并重复条目」会顺手把用户读到的位置弄丢。
        let keeperProgress = sql(SELECT_PROGRESS_ROW).get(keeperId)
        for (const loserId of loserIds) {
          if (loserId === keeperId) continue
          // 先复制关联与进度，再删 loser：顺序反了会让 loser 的级联删掉刚刚要保留的东西。
          sql(COPY_ITEM_TAGS).run(keeperId, loserId)
          if (keeperProgress === undefined) {
            const loserProgress = sql(SELECT_PROGRESS_ROW).get(loserId)
            if (loserProgress !== undefined) {
              sql(UPSERT_PROGRESS).run(
                keeperId,
                requiredText(loserProgress.version, 'reading_progress.version'),
                requiredNumber(loserProgress.ratio, 'reading_progress.ratio'),
                requiredText(loserProgress.updated_at, 'reading_progress.updated_at'),
              )
              keeperProgress = loserProgress
            }
          }
          sql(DELETE_ITEM_TAGS).run(loserId)
          sql(DELETE_TEXT).run(loserId)
          sql(DELETE_ITEM).run(loserId)
        }
      })
    },

    /**
     * 读阅读进度（M5 02）：按 (item_id, version) 匹配，版本对不上就当没有。
     *
     * 为什么判据在 SQL 之后还要在 JS 里比一次：SQL 只按主键取行（一条正文一整行），
     * 版本比较这一句两种实现都得有，写在**一处**（这里）才不会分家。
     */
    readingProgress: (itemId, contentVersion) => {
      const row = sql(SELECT_PROGRESS).get(itemId)
      if (row === undefined) return undefined
      if (requiredText(row.version, 'reading_progress.version') !== contentVersion) return undefined
      return { ratio: clampReadingRatio(optionalNumber(row.ratio, 'reading_progress.ratio')) }
    },

    /**
     * 记一次阅读进度。**缺条目一律拒绝**：progress 是条目数据的附庸，孤儿的进度行既没人读、
     * 还会在下次 force 全量清理时留下谜团（与 updateItem 的「写一次不等于创建」同一条纪律）。
     */
    saveReadingProgress: async (itemId, contentVersion, ratio) => {
      runInTransaction(() => {
        if (sql(SELECT_ITEM_EXISTS).get(itemId) === undefined) {
          throw new Error('saveReadingProgress 拒绝：条目 ' + itemId + ' 不在库里（写一次不等于创建）')
        }
        sql(UPSERT_PROGRESS).run(itemId, contentVersion, clampReadingRatio(ratio), new Date().toISOString())
      })
    },

    /** 清进度：正文缓存被淘汰时调（条目本身还在，只是正文没了）。幂等。 */
    clearReadingProgress: async (itemId) => {
      runInTransaction(() => {
        sql(DELETE_PROGRESS).run(itemId)
      })
    },

    /**
     * 读视图偏好。**读侧一律过 sanitizeViewPreferences**（src/store.ts:41-45 的承诺）：
     * 媒介里可能是别的版本写的、也可能被改坏，把垃圾透给调用方去兜 —— 兜底散在调用方迟早漏一处。
     * 已退订的源由 isKnownFeed 判掉、回落虚拟视图而**不抛错**：面板打不开比丢一次记忆更糟。
     */
    viewPreferences: () => {
      const current = readConfigFile(configPath)
      const knownFeeds = new Set(Object.keys(current.feeds))
      const knownFolders = new Set(current.folders ?? [])
      return sanitizeViewPreferences(
        current.viewPreferences,
        (feedId) => knownFeeds.has(feedId),
        (folder) => knownFolders.has(folder),
        isKnownTag,
      )
    },

    /**
     * 写视图偏好。先把 config.json 读出来（读不出来就抛 —— **绝不能**拿一个空 feeds 覆盖它，
     * 那是用户仅有的订阅副本），再把归一后的偏好与文件的其余内容一起写回。
     */
    saveViewPreferences: async (preferences) => {
      const safe = sanitizeViewPreferences(preferences, isKnownFeed, isKnownFolder, isKnownTag)
      // `{ ...current }` 带上 folders：保存视图偏好不是「重写整份订阅文件」，
      // 空目录与订阅归属必须原样保留（M2 02 的显式回归项）。
      updateConfigFile(configPath, (current) => ({ ...current, viewPreferences: safe }))
      return safe
    },

    selectUnreadIdsForScope: (filter) => {
      if (filter.feedIds !== undefined && filter.feedIds.length === 0) return []
      const conditions: string[] = ['i.read_at IS NULL']
      const args: Array<string | number> = []
      if (filter.tagId !== undefined) {
        conditions.push(BY_TAG)
        args.push(filter.tagId)
      }
      if (filter.feedIds !== undefined) {
        conditions.push(IN_FEEDS)
        args.push(JSON.stringify([...new Set(filter.feedIds)]))
      }
      if (filter.window !== undefined) {
        conditions.push(WINDOW_FILTER)
        args.push(filter.window.from, filter.window.to)
      }
      if (filter.skipKept === true) conditions.push('i.kept_unread = 0')
      if (filter.starred === true) conditions.push('i.starred = 1')
      if (filter.before !== undefined) {
        conditions.push('i.recency < ?')
        args.push(filter.before)
      }
      const text = 'SELECT i.id AS id FROM items i WHERE ' + conditions.join(' AND ') + ITEM_ORDER
      return sql(text).all(...args).map((row) => requiredText(row.id, 'items.id'))
    },

    markItemsRead: async (itemIds, readAt, options) => {
      if (itemIds.length === 0) return []
      const conditions: string[] = ['id = ?', 'read_at IS NULL']
      if (options?.skipKept === true) conditions.push('kept_unread = 0')
      if (options?.before !== undefined) conditions.push('recency < ?')
      const statement = sql('UPDATE items SET read_at = ?, kept_unread = 0 WHERE ' + conditions.join(' AND '))
      const changedIds: string[] = []
      runInTransaction(() => {
        for (const itemId of itemIds) {
          const outcome = options?.before !== undefined
            ? statement.run(readAt, itemId, options.before)
            : statement.run(readAt, itemId)
          if (outcome.changes > 0) changedIds.push(itemId)
        }
      })
      return changedIds
    },

    unmarkItemsRead: async (itemIds) => {
      if (itemIds.length === 0) return 0
      const statement = sql('UPDATE items SET read_at = NULL WHERE id = ? AND read_at IS NOT NULL')
      let changed = 0
      runInTransaction(() => {
        for (const itemId of itemIds) {
          changed += Number(statement.run(itemId).changes)
        }
      })
      return changed
    },

    deleteItems: async (itemIds) => {
      if (itemIds.length === 0) return 0
      const statement = sql(DELETE_ITEM)
      let deleted = 0
      runInTransaction(() => {
        for (const itemId of itemIds) {
          deleted += Number(statement.run(itemId).changes)
        }
      })
      return deleted
    },
  }
}
