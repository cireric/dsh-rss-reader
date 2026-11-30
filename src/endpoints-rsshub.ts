/**
 * RSSHub 组的 5 个端点与只服务它们的辅助函数（2026-11-30 从 endpoints.ts 拆出，纯搬家）。
 *
 * 分组来由（D4）：这一组是 R15 那一轮同时加的「实例池 / 探索 / 试读」。`probeFeeds` 严格说
 * 属「订阅候选试读」（与 discoverFeeds 同域），但本票不动 discoverFeeds，先按轮次成组放这里；
 * 等 discover 那一片搬家时再判断它跟谁走。
 *
 * 判定语义零变化：每个 spec 的 payload / 错误码 / 文案 / handler 体都与拆出前逐字相同。
 */
import { defineEndpoint, type EndpointCtx, type EndpointTable } from './endpoint-spec.js'
import {
  exploreBuildUrlPayload,
  exploreCatalogPayload,
  noPayload,
  probeFeedsPayload,
  saveRsshubSettingsPayload,
} from './endpoint-payloads.js'
import {
  fail,
  ok,
  type Endpoint,
  type ExploreCatalogPage,
  type ExploreRouteView,
  type RpcResult,
} from './shared.js'
import {
  buildExploreUrl,
  decodeCatalogCursor,
  encodeCatalogCursor,
  projectCatalog,
  type CatalogFilter,
  type CatalogIndex,
  type CatalogPosition,
} from './explore-catalog.js'
import { loadCatalog, type CatalogProjectResult } from './explore-catalog-fetch.js'
import { attachWeeklyTests, loadWeeklyTests, partitionRunnableRoutes } from './weekly-tests.js'
import { effectiveHideNsfw } from './rsshub-prefs.js'
import { parseRsshubBase } from './settings-schema.js'
import { probeFeeds } from './probe.js'

// ── R8b 03：探索的两个只读端点（spec §4.3 / §4.5）────────────────────────────

/** 一页的默认条数与上限（spec §4.3）：展示偏好，越界夹取不拒绝。 */
const CATALOG_PAGE_DEFAULT = 30
const CATALOG_PAGE_MAX = 100

/**
 * 实例源站 + 「这个实例当前是否可用」的唯一判据。
 *
 * 未配置是**功能关闭**（D11），不是实例故障：翻成 `not-configured` 让界面能指回设置页，
 * 同时保证这一刻零请求（B9）。非法地址也归同一个码 —— 对调用方是同一件事「没有可用的实例」，
 * 差别只在文案；地址判据仍只有 `parseRsshubBase` 这一份，不在这里重写协议 / 路径的规则。
 */
function exploreBaseOf(ctx: EndpointCtx): { ok: true; base: string } | { ok: false; result: RpcResult<never> } {
  // R15 01：实例池是唯一真相。空池 = 功能关闭（A5）；池子的第 1 条就是首选实例。
  if (ctx.rsshubSettings !== undefined) {
    const poolBase = ctx.rsshubSettings.instances()[0]
    if (poolBase === undefined) {
      return { ok: false, result: fail('not-configured', '实例池为空（未配置 RSSHub 实例），无法打开「RSSHub源」') }
    }
    return { ok: true, base: poolBase }
  }
  // 缺省分支只服务测试桩（历史用例只给 config.rsshubBase）：判据仍是同一个 parseRsshubBase。
  const base = parseRsshubBase(ctx.config.rsshubBase)
  if (base === '') {
    return { ok: false, result: fail('not-configured', '未配置 RSSHub 实例地址，无法打开「RSSHub源」') }
  }
  if (base === undefined) {
    return {
      ok: false,
      result: fail('not-configured', 'RSSHub 实例地址不合法（只支持 http(s) 源站，不能带路径 / 查询 / 参数），无法打开「RSSHub源」'),
    }
  }
  return { ok: true, base }
}

/**
 * 01 的投影 → 02 的取表之间那层**薄适配**（票面明确不许改两侧签名）。
 *
 * 投影回 `{ ok, catalog, invalid }`，取表层要 `{ ok, value, totals? }`。把 `sites` / `total`
 * 顺带塞进 `totals`，02 的成功日志就能报「N 站 / M 路由」——不必为了凑一句日志去改投影形状。
 * `invalid` 在端点这一层没有下发位置（wire 里没有它），只作为 02 日志与 01 用例的事实。
 */
function projectForLoad(raw: unknown): CatalogProjectResult<CatalogIndex> {
  const projected = projectCatalog(raw)
  if (!projected.ok) return projected
  return {
    ok: true,
    value: projected.catalog,
    totals: { siteTotal: projected.catalog.sites, routeTotal: projected.catalog.total },
  }
}

/**
 * 取表：两个端点共用同一条路径（同一份缓存、同一份失败文案）。
 *
 * 失败统一翻成 `catalog-unavailable`：拉不到表既不是调用方的请求错误（400 会让人去查自己的
 * 入参），也不是插件内部异常（internal 会让人以为代码坏了）。真正的原因（超时 / 非 JSON /
 * 内网地址被拒）由 02 原样给出，这里只加一层「拉取路由表失败」的上下文。
 */
async function loadExploreCatalog(
  ctx: EndpointCtx,
  base: string,
): Promise<{ ok: true; catalog: CatalogIndex } | { ok: false; result: RpcResult<never> }> {
  const loaded = await loadCatalog(base, projectForLoad, { fetchImpl: ctx.fetchImpl, log: ctx.log })
  if (loaded.kind === 'failure') {
    return { ok: false, result: fail('catalog-unavailable', '拉取路由表失败：' + loaded.reason) }
  }
  return { ok: true, catalog: loaded.catalog }
}

/** 入参 → 01 的检索条件；null 与缺省都当「不生效」（与 01 的 normalizeFilter 同一语义）。 */
function catalogFilterOf(
  input: {
    readonly q?: string | null
    readonly category?: string | null
    readonly namespace?: string | null
    readonly hideNsfw?: boolean | null
    readonly onlyRunnable?: boolean | null
  },
  defaultHideNsfw: boolean,
  hiddenNamespaces: readonly string[],
): CatalogFilter {
  return {
    ...(input.q === null || input.q === undefined ? {} : { q: input.q }),
    ...(input.category === null || input.category === undefined ? {} : { category: input.category }),
    ...(input.namespace === null || input.namespace === undefined ? {} : { namespace: input.namespace }),
    // 缺省值来自 config.rsshub.hideNsfw（客户端正常会显式带；直接调 API 的人拿到的也是用户配置）。
    hideNsfw: input.hideNsfw ?? defaultHideNsfw,
    onlyRunnable: input.onlyRunnable ?? false,
    // R15 07：只由宿主注入，**不读入参** —— 隐藏列表的真相只有 config.rsshub.hiddenNamespaces 一份。
    hiddenNamespaces: [...hiddenNamespaces],
  }
}

/**
 * 一页 = 游标边界之后的 `limit` 行。
 *
 * 边界行必须**还在**当前结果里：栅栏保证筛选相同、目录在同一次缓存里冻结，正常情况一定找得到；
 * 找不到只可能是 12h 过期后实例换了表。此时明确失败 —— 回第一页会让界面无限追加重复行
 *（与 spec §4.3 / B7 拒绝失配游标是同一条理由）。返回 undefined = 这一页无法定位。
 */
function catalogPageOf(
  items: readonly ExploreRouteView[],
  position: CatalogPosition | undefined,
  limit: number,
): { page: ExploreRouteView[]; hasMore: boolean } | undefined {
  let start = 0
  if (position !== undefined) {
    const boundary = items.findIndex((row) => row.namespace === position.namespace && row.path === position.path)
    if (boundary < 0) return undefined
    start = boundary + 1
  }
  const page = items.slice(start, start + limit)
  return { page, hasMore: start + page.length < items.length }
}

const RSSHUB_IMPL = {
  /**
   * **试读**（R15 10，spec §4.3.3 / A15）：只读探测，不写库、不改订阅。
   *
   * 出网与判定全在 probe.ts（那里复用 discover 的 checkCandidate）：端点只把已解析的 1–5 条
   * 地址交出去。试读**不传 trustedTarget**：候选地址不是用户自己的订阅，内网目标必须由出网层拒绝；
   * 失败原因统一成「目标被安全策略拒绝」，不回显 host / IP。
   */
  probeFeeds: defineEndpoint({
    payload: probeFeedsPayload,
    invalidMessage: 'probeFeeds 需要 1–5 条 http(s) 地址',
    to: async (input, ctx) => {
      const results = await probeFeeds(input.urls, {
        fetchImpl: ctx.fetchImpl,
        maxBytes: ctx.config.maxBytes,
      })
      return ok(results)
    },
  }),

  /**
   * RSSHub 实例池的**只读**快照（R15 01）：生效实例池 + 隐藏列表 + hideNsfw + 读侧告警。
   *
   * 与 `settings` 分开是刻意的：池子住在 `config.json`（用户订阅的同居者），不归 settings.json
   * 的标量覆盖层管。回包包一层 `rsshub` 便于 06 / 07 票往同一对象里加字段而不换端点。
   */
  rsshubSettings: defineEndpoint({
    payload: noPayload,
    to: async (_input, ctx) => {
      if (ctx.rsshubSettings === undefined) return fail('not-ready', 'RSSHub 设置服务尚未就绪')
      return ok({ rsshub: ctx.rsshubSettings.snapshot() })
    },
  }),

  /**
   * RSSHub 实例池的**写**端点（R15 01）：整份替换实例数组。
   *
   * 错误码分两种：超过 5 条 / 形状不对是 `bad-request`（文件与内存都不碰）；
   * 写盘失败是 `write-failed` —— 用户要去查磁盘 / 权限，而不是改自己输入的地址。
   * 坏地址逐条丢弃并回包 `warning`，不让一条手滑的地址把整份池子拒掉。
   */
  saveRsshubSettings: defineEndpoint({
    payload: saveRsshubSettingsPayload,
    invalidMessage: 'saveRsshubSettings 需要 instances（字符串数组）',
    to: async (input, ctx) => {
      if (ctx.rsshubSettings === undefined) return fail('not-ready', 'RSSHub 设置服务尚未就绪')
      const outcome = ctx.rsshubSettings.save({
        instances: input.instances,
        ...(input.hiddenNamespaces === undefined ? {} : { hiddenNamespaces: input.hiddenNamespaces }),
        ...(input.hideNsfw === undefined ? {} : { hideNsfw: input.hideNsfw }),
      })
      if (!outcome.ok) {
        return fail(outcome.reason === 'invalid' ? 'bad-request' : 'write-failed', outcome.message)
      }
      return ok({ rsshub: outcome.snapshot })
    },
  }),

  /**
   * 探索：分页取一页路由行（R8b 03，spec §4.3 / §6）。
   *
   * 浏览器永远拿不到整张表：宿主按需拉一次（02 的 12h 实例键缓存）→ 01 的索引里筛 → 只回这一页。
   * 三个筛子 AND 叠加、`matched` 与目录口径分开、游标栅栏全部由 01 的 `query` 与
   * `encode/decodeCatalogCursor` 判 —— 这里只做「取表、夹 limit、装配 wire 形状」。
   *
   * 只读：不写库、不改配置（探索是一次性浏览，D14 的视图状态也不落盘）。
   */
  exploreCatalog: defineEndpoint({
    payload: exploreCatalogPayload,
    invalidMessage: 'exploreCatalog 的 q / category / namespace 需为字符串，limit 需为正整数，cursor 需为字符串',
    to: async (input, ctx) => {
      const resolved = exploreBaseOf(ctx)
      if (!resolved.ok) return resolved.result
      // 周测与目录并行取：周测是一份 1.7 MB 的外部文件，串行会让首次打开多等一整份下载。
      // 先起请求、目录失败时直接返回（不等周测）—— A10 要求周测永远不拖累探索页。
      const weeklyTests = loadWeeklyTests({ fetchImpl: ctx.fetchImpl })
      const loaded = await loadExploreCatalog(ctx, resolved.base)
      if (!loaded.ok) return loaded.result
      // 任何失败都是 undefined（= 本次没有周测标注、排序退回目录原序），不抛、不报错。
      const tests = await weeklyTests

      // 配置里的 hideNsfw 是用户默认值；请求显式带了就以请求为准（探索页开关写回的就是它）。
      // 隐藏列表（R15 07）反过来：**只能**来自配置，探索页没有任何入口能覆盖它。
      const rsshub = ctx.rsshubSettings?.snapshot()
      const filter = catalogFilterOf(input, effectiveHideNsfw(rsshub?.hideNsfw), rsshub?.hiddenNamespaces ?? [])
      // 游标先过栅栏：筛选变了（B7）、周测换代（R15 06）或游标认不出（B8）都回 bad-request。
      // **绝不**把 undefined 当成「没有游标 ⇒ 从第一页开始」—— 那会让界面无限追加重复行。
      let position: CatalogPosition | undefined
      if (input.cursor !== null && input.cursor !== undefined) {
        position = decodeCatalogCursor(input.cursor, filter, tests)
        if (position === undefined) return fail('bad-request', '分页游标与当前筛选不匹配，请重新加载')
      }
      // 越界夹取不拒绝：limit 是展示偏好，不是正确性（spec §4.3）。默认 30 / 上限 100。
      const limit = Math.min(input.limit ?? CATALOG_PAGE_DEFAULT, CATALOG_PAGE_MAX)
      const { matched, items } = loaded.catalog.query(filter, tests)
      // 默认可跑优先（spec §4.2.3）：稳定分区，可跑组前移、两组组内保持目录原序。
      // 分区必须在分页之前：否则第 2 页之后的「可跑」永远排不到不可跑的行前面。
      const ranked = partitionRunnableRoutes(items, tests)
      const paged = catalogPageOf(ranked, position, limit)
      if (paged === undefined) return fail('bad-request', '分页游标已失效（目录已更新），请重新加载')
      // 周测只在**出页时**附加：目录索引按实例缓存 12h、行是冻结的，而周测 7 天才刷新一次。
      const page = attachWeeklyTests(paged.page, tests)
      const last = page[page.length - 1]
      const nextCursor = paged.hasMore && last !== undefined
        ? encodeCatalogCursor(filter, { namespace: last.namespace, path: last.path }, tests)
        : undefined
      return ok<ExploreCatalogPage>({
        siteTotal: loaded.catalog.sites,
        routeTotal: loaded.catalog.total,
        matched,
        categories: [...loaded.catalog.categories],
        items: page,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      })
    },
  }),

  /**
   * 探索：把 `{ namespace, path, values }` 拼成一个**没有 `:param` 残留**的订阅地址
   *（R8b 03，spec §4.5）。地址拼装只在宿主做，客户端只提交参数值。
   *
   * 404 与 400 的分工是承重的：未知站点 / 未知路由是「你点的这一行不在目录里」（404），
   * 缺必填参数是「这一行在，但你没填全」（400 且点名参数）。未知站点要先查目录，所以两个端点
   * 都走同一条取表路径（02 的缓存让第二次点击不再出网）。
   *
   * 只读：拼地址不订阅、不写库（订阅仍走既有的 addFeed）。
   */
  exploreBuildUrl: defineEndpoint({
    payload: exploreBuildUrlPayload,
    invalidMessage: 'exploreBuildUrl 需要 namespace / path（非空字符串）与 values（参数名 → 值）',
    to: async (input, ctx) => {
      const resolved = exploreBaseOf(ctx)
      if (!resolved.ok) return resolved.result
      const loaded = await loadExploreCatalog(ctx, resolved.base)
      if (!loaded.ok) return loaded.result

      // 站点先判：打错站点与「站点对、路由不存在」是两条不同的排障线索，文案要能区分。
      if (!loaded.catalog.rows.some((row) => row.namespace === input.namespace)) {
        return fail('not-found', '未知的站点（namespace）：' + input.namespace)
      }
      if (!loaded.catalog.rows.some((row) => row.namespace === input.namespace && row.path === input.path)) {
        return fail('not-found', '未知的路由路径：' + input.path)
      }
      // 拼装只调 01 的 buildExploreUrl：端点内不出现第二套模板解析（`*` / `{}` 的拒绝、
      // 可选段的省略、必填的点名都在那一份实现里）。
      const built = buildExploreUrl(resolved.base, input.namespace, input.path, input.values)
      if (built.kind === 'unsupported') {
        return fail('bad-request', '这条路由的路径模板含通配 / 正则段，无法安全拼出地址（' + input.path + '）')
      }
      if (built.kind === 'missing') return fail('bad-request', '缺少必填参数：' + built.parameter)
      return ok({ url: built.url })
    },
  }),
}

export const RSSHUB_ENDPOINTS: Pick<EndpointTable, 'probeFeeds' | 'rsshubSettings' | 'saveRsshubSettings' | 'exploreCatalog' | 'exploreBuildUrl'> = RSSHUB_IMPL
