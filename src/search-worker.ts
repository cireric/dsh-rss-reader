import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { type ItemView, type SearchPage, type SearchQuery } from './shared.js'
import type { ItemRecord } from './domain.js'
import { itemViewOf } from './item-view.js'
import { decodeCursor, encodeCursor, recencyOf } from './cursor.js'
// 表格的行列摊平：与 articleCharsOf / SQL 侧字符统计共用一份实现（article-text.ts 零 node 依赖，
// 在 worker 线程里 import 安全）
import { tableToText } from './article-text.js'
// 作者读侧归一化与 store / refresh 同源（R12 决策 3、20）。零依赖叶子，worker 线程里 import 安全；
// 外部改库留下的 '' / 纯空白在这里也必须落成 undefined，否则搜索行会出现空段。
import { normalizeAuthor } from './author.js'

const db = new DatabaseSync(workerData, { readOnly: true })
// 只读线程也要等写锁：避免主线程批量写入/迁移期间搜索直接抛 SQLITE_BUSY。
db.exec('PRAGMA busy_timeout = 5000')
const port = parentPort
if (!port) throw new Error('搜索必须在独立线程运行')

// 以原始正文作为缓存键，正文被替换或淘汰后，旧投影不可能重新成为候选。
const projections = new Map<string, string>()
let cachedChars = 0
db.function('rss_search_text', { deterministic: true }, (body) => {
  if (typeof body !== 'string') return ''
  const cached = projections.get(body)
  if (cached !== undefined) return cached
  let blocks: unknown
  try {
    blocks = JSON.parse(body)
  } catch (error) {
    // 单行正文损坏时降级为空串，避免一条坏缓存拖垮整次搜索。
    console.warn('[rss-reader] 搜索跳过损坏的正文缓存 JSON', error)
    return ''
  }
  if (!Array.isArray(blocks)) return ''
  const value = blocks.flatMap((block: unknown) => {
    if (block === null || typeof block !== 'object') return []
    if ('kind' in block && block.kind === 'img') {
      return ['alt', 'caption'].flatMap((field) => {
        const text = (block as Record<string, unknown>)[field]
        return typeof text === 'string' ? [text] : []
      })
    }
    // 表格没有 text / items：不认它，表里的词就搜不到（新块类型一进来就丢能力，且没有界面信号）。
    // 行列摊平复用 article-text.ts 的 tableToText —— 与字符统计 / 日志同一条实现，不在这里写
    // 第二份遍历。import 它安全：那个模块零 node 依赖。
    if ('kind' in block && block.kind === 'table') {
      return [tableToText(block as Record<string, unknown>)]
    }
    if ('items' in block && Array.isArray(block.items)) return block.items.filter((item) => typeof item === 'string')
    return 'text' in block && typeof block.text === 'string' ? [block.text] : []
  }).join('\n').toLowerCase()
  const size = body.length + value.length
  const budget = 32 * 1024 * 1024
  if (size <= budget) {
    while (cachedChars + size > budget) {
      const oldest = projections.keys().next().value
      if (oldest === undefined) break
      cachedChars -= oldest.length + (projections.get(oldest)?.length ?? 0)
      projections.delete(oldest)
    }
    projections.set(body, value)
    cachedChars += size
  }
  return value
})
db.function('rss_search_lower', { deterministic: true }, (value) => typeof value === 'string' ? value.toLowerCase() : '')

let activeFlag: Int32Array | undefined
db.function('rss_search_active', () => {
  if (activeFlag && Atomics.load(activeFlag, 0)) throw new Error('搜索已取消')
  return 1
})

type Job = { id: number; query: SearchQuery; feeds: Array<[string, string]>; limit: number; flag: Int32Array }

function search({ query, feeds, limit, flag }: Job): SearchPage {
  const titles = new Map(feeds)
  if (!titles.size || Atomics.load(flag, 0)) return { items: [] }
  const terms = [...new Set(query.text.toLowerCase().split(/\s+/u))].sort((a, b) => b.length - a.length)
  const params: Record<string, string | number> = { limit: limit + 1 }
  const predicates = terms.map((term, index) => {
    const key = 'term' + index
    params[key] = term
    // 中文和 ASCII 查询可先走 SQLite 的原生匹配。其余词仍用 Unicode 小写。
    const lower = /[^\x00-\x7f\p{Script=Han}]/u.test(term) ? 'rss_search_lower' : 'lower'
    // 作者是第四路：与上面三路同属一个 term 的 OR，逐词之间仍是 AND，所以「只返回字面命中」
    // 的语义不变。lower 必须复用上面按词选出的变量 —— 非 ASCII 词写死 SQLite lower() 会漏掉
    // 'Änne' 这类大写作者。IS NOT NULL 与正文那一路同形：显式表达「NULL 不是命中」。
    return `(instr(${lower}(i.title), :${key}) > 0 OR instr(${lower}(i.summary), :${key}) > 0
      OR CASE WHEN t.body IS NOT NULL THEN instr(rss_search_text(t.body), :${key}) > 0 ELSE 0 END
      OR (i.author IS NOT NULL AND instr(${lower}(i.author), :${key}) > 0))`
  })
  // SQLite 的 CASE 会短路。先检查较长的词，跳过已经无法满足 AND 的正文匹配。
  const match = predicates.reduceRight((rest, predicate) => `CASE WHEN ${predicate} THEN ${rest} ELSE 0 END`, '1')
  const where = []
  if (query.feedId !== undefined) {
    where.push('i.feed_id = :feed')
    params.feed = query.feedId
  } else {
    where.push('i.feed_id IN (SELECT value FROM json_each(:feeds))')
    params.feeds = JSON.stringify([...titles.keys()])
  }
  if (query.tagId !== undefined) {
    where.push('EXISTS (SELECT 1 FROM item_tags it WHERE it.item_id = i.id AND it.tag_id = :tag)')
    params.tag = query.tagId
  }
  if (query.read === 'read') where.push('i.read_at IS NOT NULL')
  if (query.read === 'unread') where.push('i.read_at IS NULL')
  if (query.starred) where.push('i.starred = 1')
  if (query.from) {
    where.push('i.recency >= :from')
    params.from = query.from
  }
  if (query.to) {
    where.push('i.recency <= :to')
    params.to = query.to + 'T23:59:59.999Z'
  }
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor)
  if (cursor) {
    where.push('i.recency <= :recency AND (i.recency < :recency OR (i.recency = :recency AND i.id > :id))')
    params.recency = cursor.recency
    params.id = cursor.id
  }
  // 用 CASE 固定取消检查的顺序，即使没有任何匹配也会检查共享标记。
  const rows = db.prepare(`SELECT i.id, i.feed_id, i.title, i.link, i.published_at, i.fetched_at,
    i.read_at, i.starred, i.kept_unread, i.summary, i.author
    FROM items i INDEXED BY ${query.feedId === undefined ? 'i2' : 'i1'}
    LEFT JOIN texts t ON t.item_id = i.id
    WHERE ${where.join(' AND ')} AND CASE WHEN rss_search_active() THEN (${match}) ELSE 0 END
    ORDER BY i.recency DESC, i.id ASC LIMIT :limit`).all(params)
  // 先只解出「记录 + 源标题」，等标签批量取回来再做投影：投影只接收最终的 tagIds。
  const decoded: Array<{ id: string; record: ItemRecord; feedTitle: string }> = []
  for (const row of rows.slice(0, limit)) {
    const { id, feed_id, title, link, published_at, fetched_at, read_at, starred, kept_unread, summary, author } = row
    if (typeof id !== 'string' || typeof feed_id !== 'string' || typeof title !== 'string'
      || typeof link !== 'string' || typeof fetched_at !== 'string') throw new Error('搜索条目格式无效')
    const feedTitle = titles.get(feed_id)
    if (feedTitle === undefined) throw new Error('搜索条目所属源无效')
    decoded.push({
      id,
      feedTitle,
      record: {
        feedId: feed_id,
        title,
        link,
        fetchedAt: fetched_at,
        starred: starred === 1,
        // 第二条读路径必须与 toItemRecord 同源：外部改库留下的 '' / 纯空白也落成 undefined。
        author: normalizeAuthor(typeof author === 'string' ? author : undefined),
        publishedAt: typeof published_at === 'string' ? published_at : undefined,
        readAt: typeof read_at === 'string' ? read_at : undefined,
        summary: typeof summary === 'string' ? summary : undefined,
        keptUnread: kept_unread === 1 || undefined,
      },
    })
  }
  // 列表行的标签编辑需要每行当前 tag id；一页一次批量查询，不在渲染路径逐条查。
  const tagMap = new Map<string, string[]>()
  if (decoded.length > 0) {
    const tagRows = db.prepare(
      'SELECT item_id, tag_id FROM item_tags WHERE item_id IN (SELECT value FROM json_each(?)) ORDER BY item_id, tag_id',
    ).all(JSON.stringify(decoded.map((entry) => entry.id)))
    for (const row of tagRows) {
      if (typeof row.item_id !== 'string' || typeof row.tag_id !== 'string') throw new Error('标签关联格式无效')
      const list = tagMap.get(row.item_id) ?? []
      list.push(row.tag_id)
      tagMap.set(row.item_id, list)
    }
  }
  // 字段表只有 src/item-view.ts 一份：overview 路径也调它，加展示字段不会再漏掉一边。
  const items: ItemView[] = decoded.map(({ id, record, feedTitle }) =>
    itemViewOf({ id, record, feedTitle, tagIds: tagMap.get(id) ?? [] }))
  if (rows.length > limit) {
    const last = items[items.length - 1]
    return { items, nextCursor: encodeCursor({ recency: recencyOf(last), id: last.id }) }
  }
  return { items }
}

port.on('message', (job: Job) => {
  activeFlag = job.flag
  try {
    port.postMessage({ id: job.id, page: search(job) })
  } catch (error) {
    port.postMessage({ id: job.id, error: String(error) })
  } finally {
    activeFlag = undefined
  }
})
