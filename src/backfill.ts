/**
 * 归档页回溯的**宿主编排**（R9 02）。
 *
 * 一次运行 = 一页归档页 + 一个篇数上限：读页 → 抽链接 → 用该源已有条目的形态筛候选 →
 * 串行抓正文与发布日期 → 入库 → 回一份逐条能读的报告（spec §4.3–4.8）。
 *
 * **全部依赖都由调用方注入**（store / config / 两个抓取实现 / now / sleep / log）：
 * 这条路径既有网络又有存储，还把 300ms 间隔与 120s deadline 写成了常量。任何一处走模块全局，
 * 测试就只能真出网、真等待，而这里要钉的恰好是「第几篇之后停」「间隔多少」「失败是否继续」。
 *
 * 依赖方向：本模块只 import 纯函数与抓取层，不 import endpoints —— 在途闸门与信封映射是端点
 * 的职责，这里只负责「一次运行」本身的语义。
 *
 * 命名说明：`backfillHistory` / `BackfillReport` 的 backfill 对应 spec 的 `history backfill`
 * （中文文档统一叫「回溯」），是这一功能的英文标识；它不是另一个叫「回填」的概念，
 * 所以不做重命名（评审把它当词义问题的结论不采纳）。
 */
import { DomainError, type DomainErrorCode } from './domain-error.js'
import { EXTRACTOR_REVISION, fetchArticle } from './article.js'
import type { Config } from './config.js'
import { sameArticleKeyOf } from './duplicates.js'
import { fetchFeed } from './feed/fetch.js'
import { deriveItemId } from './feed/item-id.js'
import { articleKeysOf, deriveLinkFilter, extractArchiveLinks, selectBackfillCandidates, validSampleLinksOf } from './history.js'
import type { BackfillFailure, BackfillReport } from './shared.js'
import { effectiveLimitOf } from './shared.js'
import type { ReaderStore } from './store.js'

/** 串行抓取的固定间隔（spec §4.3）：礼貌承诺，不进设置页。 */
const FETCH_INTERVAL_MS = 300

/** 单轮运行预算（spec §4.3）：到点不再发起新请求；已发起的请求由 fetch 层自己的 timeout 收尾。 */
const RUN_DEADLINE_MS = 120_000

/** 一次回溯的入参（端点的 payload 已在 `endpoint-payloads.ts` 声明形状）。 */
export interface BackfillInput {
  readonly feedId: string
  readonly archiveUrl: string
  /** 最多尝试的候选篇数（= 归档页文档顺序的前 N 条）。 */
  readonly limit: number
}

/** 一次回溯的依赖；除 store / config 外都给了生产默认值，测试可逐项替换。 */
export interface BackfillDeps {
  readonly store: ReaderStore
  readonly config: Config
  /** 归档页抓取（默认 `fetchFeed`）；测试注入桩件。 */
  readonly fetchFeedImpl?: typeof fetchFeed
  /** 文章页抓取（默认 `fetchArticle`）；测试注入桩件。 */
  readonly fetchArticleImpl?: typeof fetchArticle
  /** 时钟（默认 `() => new Date()`）：deadline 与 fetchedAt 都读它。 */
  readonly now?: () => Date
  /** 等待（默认 setTimeout）；测试用假实现记录间隔与推进时钟。 */
  readonly sleep?: (ms: number) => Promise<void>
  /** 运行日志（默认丢弃）；失败原因已经进报告，这里只留可诊断的轨迹。 */
  readonly log?: (message: string) => void
  /** 外部取消信号（HTTP 断开或插件卸载）。 */
  readonly signal?: AbortSignal
}

/** 预期内的失败码：由分发核按 `DomainError` 统一回带 code 的失败信封，而不是 internal。 */
export type BackfillErrorCode = DomainErrorCode

/**
 * 回溯的**预期失败**：源不存在 / 样本不足 / 上限余量为零 / 归档页读不出来。
 * 其它异常（存储写失败等）原样抛出，由 dispatch 兜成 internal —— 不把基础设施故障伪装成用户输入。
 */
export class BackfillError extends DomainError {
  constructor(code: BackfillErrorCode, message: string) {
    super(code, message)
    this.name = 'BackfillError'
  }
}

/** 默认等待实现；单独一个小函数是为了让 `sleep` 的注入点只有一处。 */
function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, ms) })
}

/**
 * 跑一次回溯。
 *
 * 预检（订阅存在 / 样本至少 3 条 / 每源上限有余量）**先于任何出网**：这三条都只读本地状态，
 * 不满足时用户应当马上得到「这个源现在不能回溯」，而不是先替他去抓一页归档页（spec A3 / A10）。
 */
export async function backfillHistory(input: BackfillInput, deps: BackfillDeps): Promise<BackfillReport> {
  const { store, config } = deps
  const now = deps.now ?? (() => new Date())
  const doFetchFeed = deps.fetchFeedImpl ?? fetchFeed
  const doFetchArticle = deps.fetchArticleImpl ?? fetchArticle
  const sleep = deps.sleep ?? defaultSleep
  const log = deps.log ?? (() => {})

  if (store.feed(input.feedId) === undefined) {
    throw new BackfillError('not-found', '订阅源不存在：' + input.feedId)
  }

  const startedAt = now().getTime()
  const stamp = new Date(startedAt).toISOString()

  const currentItems = store.listItems(input.feedId)
  const sampleLinks = currentItems.map(([, record]) => record.link)
  // 报告里的样本数必须是**有效样本**数（能 new URL 且 http(s)）：与过滤器的下限同一个口径。
  const sampleCount = validSampleLinksOf(sampleLinks).length
  const filter = deriveLinkFilter(sampleLinks)
  if (filter === undefined) {
    throw new BackfillError('bad-request', '样本不足，无法判断文章链接形态（至少需要 3 条 http(s) 的已有条目）')
  }

  // 每源保留上限：非法 / 未配置 ⇒ 不限。判据与 refresh 的 prune / seen 窗口共用 effectiveLimitOf。
  const maxItems = effectiveLimitOf(config.maxItemsPerFeed)
  const headroom = Number.isFinite(maxItems) ? Math.max(0, maxItems - currentItems.length) : Number.POSITIVE_INFINITY
  if (headroom === 0) {
    throw new BackfillError('conflict', '该源已达每源保留上限（' + maxItems + ' 条），请先调大上限或清理条目')
  }

  const archive = await doFetchFeed(input.archiveUrl, {}, {
    timeoutMs: config.timeoutMs,
    maxBytes: config.maxBytes,
    // 归档页是用户主动粘贴的目标：与 addFeed 同一策略（允许自建 / 内网）。
    // 文章页则**不带**这个标志，由 fetchArticle 走不可信目标策略（spec §4.7）。
    trustedTarget: true,
  }, deps.signal)
  if (archive.kind === 'failed') {
    throw new BackfillError('bad-request', '读取归档页失败：' + archive.reason)
  }
  if (archive.kind === 'not-modified') {
    // 归档页请求从不带条件请求凭据，304 只能说明对方行为异常；当作读取失败而不是「没有链接」。
    throw new BackfillError('bad-request', '读取归档页失败：归档页返回 304（未传条件请求，异常）')
  }

  const links = extractArchiveLinks(archive.body, archive.finalUrl)
  const matchedLinks = links.filter(filter)

  // 已知同文键：只为报告里的 existing 计数预演一次；建集合的循环只在 history.ts 的 articleKeysOf 一处。
  const knownKeys = articleKeysOf(sampleLinks)
  let existing = 0
  for (const link of matchedLinks) {
    const key = sameArticleKeyOf(link)
    if (key !== '' && knownKeys.has(key)) existing += 1
  }

  const candidates = selectBackfillCandidates({ links, filter, knownLinks: sampleLinks, limit: input.limit })
  // 记录循环前的已知基数：循环内命中 seenIds 会同时自增 existing 与 attempted，
  // remaining 必须减 initialExisting 才能避免双重扣减。
  const initialExisting = existing
  // 实际抓取上限 = min(请求篇数, 余量)；候选本身已按请求篇数截断，所以 min 只需再夹一次余量。
  const attemptCap = Math.min(input.limit, headroom)
  const cursor = store.cursor(input.feedId)
  const previousSeen = cursor?.seen ?? []
  const seenIds = new Set(previousSeen)
  const failures: BackfillFailure[] = []
  const newIds: string[] = []
  let attempted = 0
  let added = 0
  let stoppedBy: 'deadline' | 'limit' | undefined

  log('回溯开始：' + input.feedId + ' ← ' + input.archiveUrl + '（有效样本 ' + sampleCount + ' 条，候选 ' + candidates.length + ' 条）')

  let index = 0
  for (const url of candidates) {
    if (deps.signal?.aborted) break
    // 余量把候选截短了：余量用尽后不再发起请求，并如实报告「受每源上限限制」。
    if (attempted >= attemptCap) { stoppedBy = 'limit'; break }
    // 第一篇立即抓；之后每篇前等 300ms（spec §4.3 的礼貌承诺）。
    if (index > 0) await sleep(FETCH_INTERVAL_MS)
    if (deps.signal?.aborted) break
    index += 1
    // 检查必须在**发起请求之前**：到点后再发一篇就是越过了单轮预算。
    if (now().getTime() - startedAt >= RUN_DEADLINE_MS) { stoppedBy = 'deadline'; break }
    attempted += 1
    const fetched = await doFetchArticle(url, {
      timeoutMs: config.timeoutMs,
      // 正文的独立上限：单篇文章比 feed 大，沿用 article 端点的同一个配置键（spec §4.7）。
      maxBytes: config.articleMaxBytes,
    }, deps.signal)
    if (deps.signal?.aborted) break
    if (fetched.kind === 'failed') {
      // 单篇失败只记一条、继续下一篇；不重试（spec §4.3）。
      failures.push({ url, reason: fetched.reason })
      log('回溯失败：' + url + ' → ' + fetched.reason)
      continue
    }
    const title = fetched.title?.trim() ?? ''
    if (title === '') {
      failures.push({ url, reason: '没有可识别的标题' })
      continue
    }
    const publishedAt = fetched.publishedAt
    if (publishedAt === undefined) {
      // 日期必须真实：认不出就跳过，绝不拿抓取时间冒充（spec §4.4 / A6）。
      failures.push({ url, reason: '无发布日期' })
      continue
    }

    const itemId = deriveItemId(input.feedId, { link: url })
    const key = sameArticleKeyOf(url)
    if (store.item(itemId) !== undefined || seenIds.has(itemId) || (key !== '' && knownKeys.has(key))) {
      // 判重范围 = 该源现有条目 + 本次已入库（spec §4.5）；seen 里的老 id 也算「见过」，
      // 否则回溯会把被保留量裁掉的老文章重新写成一条未读。
      existing += 1
      continue
    }

    await store.saveItem(itemId, {
      feedId: input.feedId,
      title,
      link: url,
      publishedAt,
      fetchedAt: stamp,
      starred: false,
      // 正文缓存与「打开时再抓」写的是同一份形状；revision 必须跟着抽取器走，否则下次打开会重抓。
      article: {
        fetchedAt: stamp,
        revision: EXTRACTOR_REVISION,
        title,
        blocks: fetched.blocks,
        frameable: fetched.frameable,
      },
    })
    newIds.push(itemId)
    seenIds.add(itemId)
    if (key !== '') knownKeys.add(key)
    added += 1
  }

  if (newIds.length > 0) {
    // 去重窗口的截断规则与 refresh 一致：本次新增在前（批次内保持归档页文档顺序），
    // 历史窗口在后，只截断最老的那批。非法上限 ⇒ 不截断。与 refresh 唯一的差别是写入时机：
    // 回溯只写 seen，不碰 cursorAt（见下）。
    const seenLimit = effectiveLimitOf(config.maxSeenPerFeed)
    const nextSeen = [...newIds, ...previousSeen]
    await store.saveCursor(input.feedId, {
      seen: Number.isFinite(seenLimit) ? nextSeen.slice(0, seenLimit) : nextSeen,
      // 只写 seen：cursorAt 是刷新自己的进度（上一次 feed 抓到哪儿）。回溯没读它就不写，
      // 拿本次开始时间冒充等于把刷新游标推到现在（spec §4.5「没有就不写，不自造抓取时间」）。
      ...(cursor?.cursorAt === undefined ? {} : { cursorAt: cursor.cursorAt }),
    })
  }

  // remaining 的口径：**全部可用候选**（形态命中 − 已存在）里这次没发起抓取的条数。
  // 被请求篇数截断的、被每源余量挡下的、被 deadline 拦下的都要算进来；用 candidates.length
  // 会把「limit 截掉的那一批」丢掉，于是 limit=1、10 条候选时反而报 remaining=0。
  const remaining = Math.max(0, matchedLinks.length - initialExisting - attempted)
  if (remaining === 0) stoppedBy = undefined
  log('回溯结束：' + input.feedId + ' 新增 ' + added + ' 篇，失败 ' + failures.length + ' 篇，剩余 ' + remaining + ' 篇')

  return {
    feedId: input.feedId,
    archiveUrl: input.archiveUrl,
    sampleCount,
    archiveLinks: links.length,
    matched: matchedLinks.length,
    existing,
    attempted,
    added,
    failures,
    ...(stoppedBy === undefined ? {} : { stoppedBy }),
    remaining,
  }
}
