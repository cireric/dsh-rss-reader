/**
 * 自持存储与刷新的生命周期：打开 → 刷新 → 关停。
 *
 * 2026-10-15 从 src/index.ts 的 apply 闭包搬来（H2）。搬它的理由不是「文件太大」，是那七条
 * 顺序约束此前**没有任何可直测的 Interface**——它们只活在闭包与注释里，要测「teardown 不把库
 * 关在正在写的刷新底下」只能走 apply 并伪造整个宿主（tests/teardown-race.test.mjs 的 39 行假 ctx）。
 *
 * **与 ctx 无关**是刻意的：本 module 不 import cordis、不碰 webServer、不读 ctx.logger。
 * 宿主接线留在 src/index.ts（那里还要同步登记 effect）。
 *
 * 搬过来之后，下面每条约束各有一条测试（tests/lifecycle.test.mjs）：
 *  ① 打开序列 9 步的顺序不变（assertSubscriptionsNotLost 必须在建 store 之前，否则守卫抛错时
 *     这一代已半装好、ready() 会开始交出 store）；
 *  ② 守卫抛错时**自己关 db**（此刻句柄尚未登记，teardown 关不到；不关 = 每次重载漏一个连接）；
 *  ③ cancelled 为真时建出来的库立刻关掉并 return（否则下次装载撞 SQLITE_BUSY）；
 *  ④ refreshSignal 的三态不变（只有调用方的 / 只有本代的 / 两者的 any）；
 *  ⑤ refreshNow 的六个分支顺序不变（not-ready → total → in-flight → 单源冷却 → 轮转节流 → 取源；
 *     「单源冷却」是 FR-02 新增的一步，只在带 feedId 时生效）；
 *  ⑥ stop = abort → 等落定 → 关句柄 → 清信号，重复调用是空操作；
 *  ⑦ ready() = cancelled ? undefined : store。
 */
import { ensureStorageRoot } from './storage/paths.js'
import { pruneOldLogs } from './storage/log-file.js'
import { openDatabase, migrateSchema } from './storage/db.js'
import { configFileMissing, readConfigFile } from './storage/config-file.js'
import { createSqliteStore } from './store-sqlite.js'
import { normalizeFeedUrl, refreshFeeds, selectStalestFeeds, type FeedOutcome, type RefreshOptions } from './refresh.js'
import { createRsshubCooldown } from './rsshub-failover.js'
import { repairIdentities } from './identity-repair.js'
import type { Config } from './config.js'
import type { ReaderStore } from './store.js'
import { FEED_REFRESH_COOLDOWN_MS, type RefreshRun } from './shared.js'
import type { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

export interface LifecycleDeps {
  readonly config: Config
  readonly storagesRoot: string
  readonly configFile: string
  readonly log: (message: string) => void
  /** 每代一个 controller（不是 signal —— stop 要能 abort 它）；生产不传 */
  readonly controllerFactory?: () => AbortController
  /**
   * 刷新摘要的措辞：**必填**，虽然本 module 只负责跑与记。
   *
   * 为什么不给可选：2026-10-15 独立评审实测，「启动刷新落定」那条判据依赖的就是这行日志
   * （tests/teardown-race.test.mjs 的「在途刷新必须在 stop 内落定」读的是它）。做成可选时
   * 调用方不传就静默少一行日志——本轮 Task 4 的第一次红正是撞在这里，而新读者会以为
   * 「不传 summarize」是合法用法。措辞归宿主（人看的），但**必须给**。
   */
  readonly summarize: (outcomes: readonly FeedOutcome[]) => string
  /**
   * 当前生效的 RSSHub 实例池（R15 02，spec §4.1.3）：刷新成功时用它识别来源并补写字段。
   *
   * 必须是**闭包**而不是构造时快照：设置页保存池子后，下一轮刷新就要用新值。
   * 缺省 = 空池（测试夹具与「未配置 RSSHub」同义：不识别任何源）。
   */
  readonly instances?: () => readonly string[]
}

export interface Lifecycle {
  /** 开始这一代的装载链。同步返回 promise —— 登记 effect 的那一段不许 await。 */
  start(): Promise<void>
  /** abort → 等落定 → 关句柄。重复调用是安全的空操作。 */
  stop(): Promise<void>
  /** 未就绪或已关停时返回 undefined */
  ready(): ReaderStore | undefined
  /**
   * 刷新订阅源；返回**这一轮到底发生了什么**（RefreshRun）。
   *
   * 为什么不只回 boolean：界面要显示「本轮尝试 X/Y 个源」，还要把「被节流」「并入在途」与
   * 「真抓了但一条都没新增」区分开 —— 一个布尔值分不出这三件事（M4 02 的验收项）。
   */
  refreshNow(options?: { force?: boolean; signal?: AbortSignal; feedId?: string }): Promise<RefreshRun>
  /** 上一轮**轮转**完成时刻（从未完成过 = undefined）—— 端点的 refreshedAt 读它 */
  lastRefreshCompletedAt(): number | undefined
  /** 当前代的中止信号（用于与外部 HTTP 取消信号合并）。 */
  signal(): AbortSignal | undefined
  /** 登记一个在途异步操作（如写端点）：stop() 会在关库前等它落定。 */
  track<T>(promise: Promise<T>): Promise<T>
  /** 正文抓取尝试时刻（内存态，每代一份；重启后允许再抓一次） */
  readonly articleAttempts: Map<string, number>
}
export function createLifecycle(deps: LifecycleDeps): Lifecycle {
  const { config, storagesRoot, configFile, log } = deps

  let database: DatabaseSync | undefined
  let store: ReaderStore | undefined
  let cancelled = false
  let lastCompletedAt: number | undefined
  let inFlight: Promise<void> | undefined
  /** 在途轮归属者的取消信号（与 inFlight 同生同灭）：用来判断「这一轮是不是正在被中止」。 */
  let inFlightSignal: AbortSignal | undefined
  /** 这一代装载链本身的 promise。stop 必须等它：链中间有几次 await（种子/身份修复），它们在写库。 */
  let generation: Promise<void> | undefined
  /** 这一代自己的中止信号。它的存在理由见 stop() 与 refreshSignal 的注释。 */
  let generationSignal: AbortSignal | undefined
  /** 已跑过的 start —— 重复 start 是幂等的（不重跑装载链） */
  let started = false
  let stopped = false
  /** 这一代的 controller；stop 靠它 abort 在途抓取（signal 本身没有 abort） */
  let controller: AbortController | undefined

  const articleAttempts = new Map<string, number>()
  /** 在途端点集合：stop() 关库前必须排空，避免在途写端点撞 database is not open。 */
  const activeDispatches = new Set<Promise<unknown>>()
  const track = <T>(promise: Promise<T>): Promise<T> => {
    activeDispatches.add(promise)
    const done = (): void => { activeDispatches.delete(promise) }
    promise.then(done, done)
    return promise
  }
  /** RSSHub 实例切换冷却表：每代一份，热重载后不再残留上一代的连败计数。 */
  const rsshubCooldown = createRsshubCooldown()

  /**
   * 单源刷新的按源冷却（FR-02）：feedId → 上次**单源尝试**时刻（毫秒）。
   *
   * 名字必须带上 `SingleFeed`：它记的是「这个源上次被单独点刷新是什么时候」，与客户端
   * `feedRefreshNextAt`（同一件事的**冷却截止**）以及 `lastCompletedAt`（轮转完成钟）都不是一回事；
   * 三个时钟混名会让「谁该写到哪个变量」只能靠读完整段代码才分得清。
   *
   * 内存态、每代一份、随 lifecycle 回收、不落盘：重启后允许立刻再刷一次，这个代价远小于
   * 把一个短命时钟写进 config.json（那是一份用户要备份的订阅真相，不该混进运行时状态）。
   * 不清理过期键：键域是「用户点过刷新的源」，量级 ≤ 订阅数；为未观测到的规模加清理规则，
   * 只会多一条没人验证的分支。
   */
  const lastSingleFeedRefreshAt = new Map<string, number>()

  const ready = (): ReaderStore | undefined => (cancelled ? undefined : store)

  /**
   * 孤儿条目：`items` 里 feed_id 已不在当前订阅集合的行。**只报告，不删**（ADR-0002）。
   *
   * 正常退订是一次变更，不会留下孤儿；出现即说明某次变更半途失败，或有人手工改库。
   * 删数据必须有人发话，所以这里只让它在日志里现身，并点出是哪个源（否则看日志的人还得自己查）。
   * 代价是装载时一次 GROUP BY feed_id（走 i1 索引，见 src/storage/db.ts:267；耗时未实测），不进热路径。
   */
  const reportOrphanItems = (db: DatabaseSync, logLine: (message: string) => void): void => {
    const feeds = new Set(
      configFileMissing(configFile) ? [] : Object.keys(readConfigFile(configFile).feeds),
    )
    const rows = db.prepare('SELECT feed_id AS feed_id, COUNT(*) AS n FROM items GROUP BY feed_id').all()
    let orphans = 0
    const sources: string[] = []
    for (const row of rows) {
      const feedId = row.feed_id
      const count = row.n
      if (typeof feedId !== 'string' || typeof count !== 'number') {
        throw new Error('读不出条目按源的分组（返回 ' + JSON.stringify(row) + '）：库被外部改动过？')
      }
      if (!feeds.has(feedId)) {
        orphans += count
        sources.push(feedId + '×' + count)
      }
    }
    if (orphans > 0) {
      // 只列前三个源，余下用「等」收尾：日志是给人看的，不是导出清单。
      const shown = sources.slice(0, 3).join('、') + (sources.length > 3 ? ' 等' : '')
      logLine('检测到 ' + orphans + ' 条孤儿条目（' + shown + '）：只报告不删除，见 ADR-0002')
    }
  }

  /**
   * 「订阅映射丢了，但条目还在」必须响亮失败 —— config.json 是用户订阅的唯一可备份副本。
   * 与首次安装的区分：items 为 0 时一路放过；只有「有数据却没了订阅」才是故障。
   *
   * 必须在建 store **之前**跑：它一旦通过，后面每一步都带着一份已证明可用的订阅；放在 store
   * 之后的话，中间任何一步都可能先写库，而守卫抛错时这一代已经半装好了。
   */

  const assertSubscriptionsNotLost = (db: DatabaseSync): void => {
    // 文件在不在分两类：在 ⇒ 读一遍（读不出来由 readConfigFile 响亮抛错，既有语义）；
    // 不在 ⇒ 只有「库里也没条目」才是首次安装。
    const file = configFileMissing(configFile) ? undefined : readConfigFile(configFile)
    const row = db.prepare('SELECT COUNT(*) AS n FROM items').get()
    const stored = row?.n
    if (typeof stored !== 'number') {
      throw new Error('读不出订阅库的条目数（返回 ' + JSON.stringify(row) + '）：库被外部改动过？')
    }
    if (stored === 0) return
    if (file === undefined) {
      throw new Error(
        '订阅库里有 ' + stored + ' 条条目，但订阅文件 ' + configFile + ' 不存在 —— 订阅映射无从重建。' +
          '请从备份恢复该文件。不静默继续：那会让用户看到一份空订阅列表。',
      )
    }
    if (Object.keys(file.feeds).length === 0) {
      // 正常退订会把条目一起删（store.deleteSubscription），所以「feeds 空 + 条目 > 0」只可能是
      // 订阅映射丢了/被清空了 —— 与 scripts/verify-backup.mjs 的第四条判据逐字同义，
      // docs/ops/backup-restore.md §4 承诺「与装载路径同一条判据」，这里把它补成真的。
      throw new Error(
        '订阅库里有 ' + stored + ' 条条目，但订阅文件 ' + configFile + ' 里一条订阅都没有 —— 订阅映射丢了。' +
          '请从备份恢复该文件（若确属退订光了，请先备份 rss.db 再手工清库）。' +
          '不静默继续：那会让用户看到一份空订阅列表。',
      )
    }
  }  /** 把 Config.feeds 里还没落库的源幂等写进新存储（订阅源的真相在 config.json 里）。 */
  const seedConfiguredFeeds = async (target: ReaderStore): Promise<number> => {
    let seeded = 0
    for (const raw of config.feeds) {
      let feedId: string
      try {
        feedId = normalizeFeedUrl(raw)
      } catch {
        log('忽略非法订阅源：' + raw)
        continue
      }
      if (target.feed(feedId) === undefined) {
        await target.saveFeed(feedId, { url: feedId })
        seeded += 1
      }
    }
    return seeded
  }

  /**
   * 交给 refreshFeeds 的中止信号 = 调用方自带的 **叠加** 这一代自己的信号。
   *
   * **为什么必须叠加**（2026-10-13 真机缺陷的一半）：stop 只 abort 了 controller，而面板点刷新
   * 那条路径是 refreshNow() —— 一个 signal 都没带，于是 abort 到不了在途的抓取，stop 若不等它就会
   * 在它还在写的时候关掉句柄。两个信号都缺席时返回 undefined：fetchFeed 对 undefined 的处理与原先
   * 逐字相同（它自己还有一层 AbortSignal.timeout，不走这条路也不会挂死）。
   */
  const refreshSignal = (own?: AbortSignal): AbortSignal | undefined => {
    if (generationSignal === undefined) return own
    if (own === undefined || own === generationSignal) return generationSignal
    return AbortSignal.any([own, generationSignal])
  }

  /**
   * 以「并入者」身份等在途轮落定；调用方中止时只退出等待。
   *
   * 并入者不是这一轮的归属者，它退出绝不能把别人正在跑的抓取一起掐断（inFlight 是共享的）。
   * 用事件而不是轮询：中止当场返回；轮次正常结束时摘掉监听。
   */
  const waitForInFlight = async (signal: AbortSignal | undefined): Promise<void> => {
    const pending = inFlight
    if (pending === undefined) return
    if (signal === undefined) {
      await pending
      return
    }
    if (signal.aborted) return
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        signal.removeEventListener('abort', finish)
        resolve()
      }
      signal.addEventListener('abort', finish, { once: true })
      void pending.then(finish, finish)
    })
  }

  /**
   * 抓取参数 = 轮转与单源**共用**的那一份（FR-02）。
   *
   * 单源轮不许复制一条抓取路径：limits / 并发 / 正文预算 / 实例池任何一处各写一份，
   * 单源刷新与轮转刷新的行为迟早分家（最典型的是漏了 instances ⇒ 单源轮认不出 RSSHub 来源）。
   * 每次调用现读实例池：设置页保存后下一轮即生效。
   */
  const refreshOptions = (): RefreshOptions => ({
    limits: { timeoutMs: config.timeoutMs, maxBytes: config.maxBytes, trustedTarget: true },
    maxItemsPerFeed: config.maxItemsPerFeed,
    maxSeenPerFeed: config.maxSeenPerFeed,
    maxContentChars: config.maxContentChars,
    maxArticleCacheChars: config.maxArticleCacheChars,
    refreshConcurrency: config.refreshConcurrency,
    instances: deps.instances?.() ?? [],
    rsshubCooldown,
  })

  /**
   * 刷新订阅源：缺省按轮转取最旧的 K 个（受最小间隔节流）；带 feedId 则只抓这一个源
   * （受按源 30s 冷却，不盖轮转完成钟）。
   * @returns 这一轮发生了什么（见 RefreshRun）：真抓了 / 被节流 / 并入在途 / 未就绪
   */
  const refreshNow = async (
    options: { force?: boolean; signal?: AbortSignal; feedId?: string } = {},
  ): Promise<RefreshRun> => {
    const target = ready()
    if (!target) return { outcome: 'not-ready', attempted: 0, total: 0 }
    // Y（分母）= **本轮开始时**的已订阅数。三条「没发起」的路径也要带真值：否则界面上的
    // X/Y 会变成 0/0，看起来像订阅表空了 —— 而那正是最需要说清楚「这轮没抓」的时刻。
    const total = target.listFeeds().length
    // 已有在途刷新：等它结束即可，不叠加第二次网络风暴。单源与轮转**共用**这一个互斥：
    // 在途时单源请求同样只并入、不排队（否则一次点击会在全量轮结束后又开一轮网络风暴）。
    //
    // ⚠️ 在途轮可能**正被它的归属者中止**（面板关掉 / 被客户端更新的一条刷新请求顶掉）：
    // 并入一个正在中止的轮等于什么都没做（客户端还拿到了 `in-flight`「本次未刷新」）。
    // 这时等它真正收尾后重走一遍判断（通常就是新起一轮），而不是把它当正常在途消化掉。
    while (inFlight !== undefined) {
      const roundSignal = inFlightSignal
      // 并入者退出只停自己的等待（waitForInFlight 的注释）；共享轮次照常跑完。
      await waitForInFlight(options.signal)
      if (options.signal?.aborted === true) return { outcome: 'in-flight', attempted: 0, total }
      if (roundSignal?.aborted === true) continue
      return { outcome: 'in-flight', attempted: 0, total }
    }
    // 等完那一轮之后这一代可能已经卸载（stop 的 abort 正是让被并入的轮中止的原因）：
    // 卸载之后不许再新起一轮，按既有「未就绪」口径回。
    if (ready() === undefined) return { outcome: 'not-ready', attempted: 0, total: 0 }
    // 「调用方主动取消」的判据：调用方的 signal 中止、而这一代没有在卸载。
    // 插件卸载（这一代的 signal 中止）仍按既有判据把「已中止」记进源记录（teardown-race 的验收）。
    const callerCancelled = (): boolean => options.signal?.aborted === true && generationSignal?.aborted !== true
    // ── 单源刷新（FR-02）：带 feedId 就只抓这一个源，跳过 selectStalestFeeds ──────────
    // 分支顺序刻意放在轮转节流**之前**：单源轮有自己按源的短冷却，不该被上一轮全量的
    // lastCompletedAt 挡掉（那正是本项要解决的问题：失败源刚在全量轮里失败，用户点刷新要能立刻重试）。
    const feedId = options.feedId
    if (feedId !== undefined) {
      // 竞态兜底：正常的未知 id 由端点预检回 not-found；走到这里只剩「请求前被退订」。
      // 不抛错、不发请求 —— 界面按 §3.6 显示「该源已不在订阅里」。
      if (!target.listFeeds().some(([id]) => id === feedId)) {
        return { outcome: 'ran', attempted: 0, total }
      }
      // 按源冷却：force **不**绕它（spec §3.3）。lastCompletedAt 说的是「上一轮轮转」，
      // 与「这个源刚才被单独点过没有」是两个问题，所以用另一张表、另一把尺。
      const lastFeedRefreshAt = lastSingleFeedRefreshAt.get(feedId)
      const attemptedAt = Date.now()
      if (lastFeedRefreshAt !== undefined && attemptedAt - lastFeedRefreshAt < FEED_REFRESH_COOLDOWN_MS) {
        const waitMs = FEED_REFRESH_COOLDOWN_MS - (attemptedAt - lastFeedRefreshAt)
        log('单源刷新被节流：' + feedId + ' 距上次尝试不足 '
          + Math.round(FEED_REFRESH_COOLDOWN_MS / 1000) + 's（还需等 ' + Math.ceil(waitMs / 1000) + 's）')
        return { outcome: 'throttled', attempted: 0, total, waitMs }
      }
      // 到了 ⇒ **先记时间再抓**。失败的尝试同样消耗冷却（与 lastAttemptedAt 同一条纪律）：
      // 否则一个坏源会被连点打成请求风暴，而界面上的失败提示恰恰最容易诱发连点。
      lastSingleFeedRefreshAt.set(feedId, attemptedAt)
      const singleSignal = refreshSignal(options.signal)
      inFlightSignal = singleSignal
      inFlight = (async () => {
        const outcomes = await refreshFeeds(
          [feedId], target, refreshOptions(), singleSignal, callerCancelled)
        log(deps.summarize(outcomes))
      })()
      try {
        await inFlight
        // ⚠️ 单源轮**不盖** lastCompletedAt：它只由轮转轮盖。否则用户点一次单源刷新，
        // 下一轮全量就要多等一个 minRefreshIntervalMs（默认 10 分钟），这正是 FR-02 的起因。
        return { outcome: 'ran', attempted: 1, total }
      } finally {
        inFlight = undefined
        inFlightSignal = undefined
      }
    }
    if (!options.force && lastCompletedAt !== undefined
      && Date.now() - lastCompletedAt < config.minRefreshIntervalMs) {
      // 被节流时把「还剩多久」记进日志：否则界面上只表现为「点了没反应」，
      // 用户与 agent 都无法区分「没抓」和「抓了没新内容」。
      const waitMs = config.minRefreshIntervalMs - (Date.now() - lastCompletedAt)
      const waitSec = Math.ceil(waitMs / 1000)
      log('刷新被节流：距上次完成不足 ' + Math.round(config.minRefreshIntervalMs / 1000) + 's（还需等 ' + waitSec + 's）')
      return { outcome: 'throttled', attempted: 0, total, waitMs }
    }
    // 取源：不是全量，而是最旧的 K 个（纯函数，见 refresh.ts）。一轮的时长与源数脱钩，
    // 而「没被选中的下一轮最旧」（按**上次尝试**排序，失败的尝试也算）保证谁都不饿死。
    // force 只绕过节流，**不绕过**轮转 —— 那不是待修的 bug，是「有界」的代价。
    const subscriptions = selectStalestFeeds(target.listFeeds(), config.refreshFeedsPerRound)
    const roundSignal = refreshSignal(options.signal)
    inFlightSignal = roundSignal
    inFlight = (async () => {
      const outcomes = await refreshFeeds(
        subscriptions, target, refreshOptions(), roundSignal, callerCancelled)
      log(deps.summarize(outcomes))
    })()
    try {
      await inFlight
      // ⚠️ 只要这一轮**真的发起了抓取**就打上完成时间 —— 包括 K 个源全部失败的轮次。
      // 轮转仍在推进（失败的尝试也盖 lastAttemptedAt），只是下一轮要等满 minRefreshIntervalMs：
      // 节流的目的是「别捶网络」，而这一轮确实捶了 K 次；反过来「全失败就不节流」会让一个坏源
      // 被连续快节奏重试。
      // 被取消的轮次不算「完成」：不写完成时间，否则用户关一次面板就白等一个最小间隔。
      if (roundSignal?.aborted !== true) lastCompletedAt = Date.now()
      // X = **实际尝试**的源数（本轮选中的那批），不是订阅总数：X/Y 的意义正是「这一轮摸了几个」。
      return { outcome: 'ran', attempted: subscriptions.length, total }
    } finally {
      inFlight = undefined
      inFlightSignal = undefined
    }
  }

  const start = async (): Promise<void> => {
    // 重复 start 是幂等的：effect 只会登记一次，而直接驱动本 module 的测试可能调多次。
    if (started) {
      await generation
      return
    }
    started = true
    controller = deps.controllerFactory === undefined ? new AbortController() : deps.controllerFactory()
    generationSignal = controller.signal
    generation = (async () => {
      try {
        // 打开序列的顺序**不能换**（src/storage/db.ts 与 store-sqlite.ts 各有一个握手）：
        // 建目录 → 清超期日志 → 开库（pragma + 版本闸）→ 建表盖章 → 订阅守卫 → 建 store →
        // 种子 → 身份修复 → 启动刷新。少了 migrateSchema 会被 store 的版本握手当场拒绝
        // （响亮的失败，好过写到一半才发现）。
        ensureStorageRoot(storagesRoot)
        // 装载时清一次超期日志（保留 14 天）。失败**不许拖垮装载**：日志是诊断面不是数据面。
        if (config.logFile === '') {
          try {
            const pruned = pruneOldLogs(storagesRoot)
            if (pruned > 0) log('清理超期日志 ' + pruned + ' 个（保留 14 天）')
          } catch (error) {
            log('清理超期日志失败（不影响装载）：' + String(error))
          }
        }
        const db = openDatabase(join(storagesRoot, 'rss.db'))
        try {
          migrateSchema(db)
          assertSubscriptionsNotLost(db)
          reportOrphanItems(db, log)
        } catch (error) {
          // 这个句柄此刻还**没有**登记到 database（下面的 database = db 才登记），所以 stop 的
          // 「先看 database 再 close」关不到它 —— 失败路径必须自己关。不关的后果是每失败一次泄漏
          // 一个 SQLite 连接，而守卫抛错恰恰是**最可能反复发生**的那种失败。关失败也要留痕。
          try {
            db.close()
          } catch (closeError) {
            log('装载失败后关闭订阅库也失败：' + String(closeError))
          }
          throw error
        }
        if (cancelled) {
          // 取消途中才建出来的库必须立刻关掉：句柄留着会让下一次装载撞 SQLITE_BUSY / 上一代
          // 写队列未排空（docs/pitfalls.md §4.6 同类的坑）。关失败必须留痕，不许吞。
          try {
            db.close()
          } catch (error) {
            log('取消途中关闭订阅库失败：' + String(error))
          }
          return
        }
        database = db
        store = createSqliteStore(db, configFile)
        const seeded = await seedConfiguredFeeds(store)
        if (seeded > 0) log('新增订阅源种子 ' + seeded + ' 个')
        // 身份修复：把历史上因「源换 id 形态」分叉出的重复条目合并回一条（幂等，不出网）。
        const repaired = await repairIdentities(store)
        if (repaired.merged > 0) {
          log('身份修复：合并 ' + repaired.groups + ' 组重复条目（共 ' + repaired.merged + ' 条并入幸存者，用户状态已保留）')
        }
        if (config.refreshOnStart) await refreshNow({ force: true, signal: generationSignal })
        else log('refreshOnStart=false，跳过启动刷新')
      } catch (error) {
        log('装载失败：' + String(error))
      }
    })()
    return generation
  }
  const stop = async (): Promise<void> => {
    // 重复 stop 是安全的空操作（effect 可能重放；异常路径也可能再进来一次）。
    if (stopped) {
      await Promise.all([generation, inFlight])
      return
    }
    stopped = true
    cancelled = true
    // ① 先中止：abort 让在途的抓取当场以「已中止」收束（refreshSignal 保证它到得了每一轮，
    //    含不带 signal 的面板那条）。
    controller?.abort()
    // ② 再等在途刷新与装载链**落定**，③ 最后关句柄 —— 顺序不能换。
    //
    // **病象**（2026-10-13 真机日志，两次）：两次成功装载之间夹着
    //   [..] 装载失败：Error: database is not open
    // **根因**：teardown 曾是「abort 之后同步 close」。abort 只对**真的带了这个 signal** 的调用
    // 有效，而面板点刷新那条一个 signal 都没带；refreshNow 早在进入时就把 store 抓在手里
    // （ready() 只挡得住**下一次**取 store），于是它继续在已关闭的句柄上写。
    // **修法**：abort → 等这一代落定 → close。等待是有界的：每个抓取带 AbortSignal.timeout，
    // 且 SQLite 不中断进行中的写语句，所以每一刻都有尽头。
    //
    // ⚠️ 这个 await **不许**抛出去：effect 的 teardown 抛错会把「资源已回收」变成宿主侧的失败。
    // 但也不能吞（AGENTS.md 禁空 catch）：真的以异常收尾时留痕。
    try {
      await Promise.all([generation, inFlight])
    } catch (error) {
      log('等待在途刷新结束时出错（句柄仍会被关闭，不影响本次回收）：' + String(error))
    }
    // 排空在途异步端点（如写盘中的 markRead / backfillHistory）：直到最后一个落定才关库。
    while (activeDispatches.size > 0) {
      await Promise.allSettled([...activeDispatches])
    }
    if (database) {
      try {
        database.close()
      } catch (error) {
        log('关闭订阅库失败：' + String(error))
      }
    }
    // 这一代已经收摊：信号清掉，免得这一代被复用/再次 teardown 时还看着一个已中止的信号
    //（那会让下一次抓取一出发就被 abort —— 表现为「插件重载后再也不刷新」）。
    generationSignal = undefined
  }

  return {
    start,
    stop,
    ready,
    refreshNow,
    lastRefreshCompletedAt: () => lastCompletedAt,
    signal: () => generationSignal,
    track,
    articleAttempts,
  }
}
