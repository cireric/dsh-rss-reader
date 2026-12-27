/**
 * 端点声明的**唯一一份**：`defineEndpoint` 构造器与它消费 / 产出的四个类型。
 *
 * 为什么单独一个文件（2026-11-30，endpoints-split D2）：端点表要按域拆成多个模块，
 * 每个模块都要用同一个构造器。若把构造器留在 endpoints.ts 再 `export` 出去，
 * 就会形成 `endpoints.ts` ↔ 各端点模块的**值**循环 —— 模块初始化顺序变成隐性契约。
 * 声明层集中在这里，三边都只是 import，没有任何环。
 *
 * 与 `endpoint-payloads.ts` 同一个分工：那里是「入参形状」，这里是「怎么算一个端点」。
 * 本文件不含业务：没有一个 handler、不读 store、不出网。
 */
import type { ZodType } from 'zod'
import { fail, type Endpoint, type RefreshRun, type RpcResult } from './shared.js'
import type { AccountEndpoint, EndpointPayloads, EndpointReplies } from './endpoint-contract.js'
import type { Config } from './config.js'
import type { ReaderStore } from './store.js'
import type { createSearch } from './search.js'
import type { SettingsControl } from './settings-control.js'
import type { RsshubSettingsControl } from './rsshub-settings.js'
import type { SourcePackControl } from './source-pack.js'
import type { DisplayWindowBounds } from './display-window.js'
import type { fetchFeed } from './feed/fetch.js'
import type { fetchArticle } from './article.js'
import type { TranslateProber, TranslateServices } from './translate.js'
import type { CatalogLoader } from './explore-catalog-fetch.js'
import type { RadarLookup } from './radar.js'
import type { WeeklyTestsLoader } from './weekly-tests.js'
import type { ProbeFeeds } from './probe.js'

/**
 * handler 拿到的请求上下文：一次请求解析一次。
 *
 * 为什么 store 是**值**而不是字段级的 ready()：每代装载会换掉 store（index.ts 的闭包变量），
 * 跨请求缓存句柄会在换代后悬垂。
 *
 * 为什么同时又带上 ready()：有两条路径在 await 之后还要**重新确认**句柄在不在 ——
 * refresh 端点 await 完一轮刷新、buildOverview 再去取数时，teardown 可能已经把这一代收摊了
 * （index.ts:460 的注释：「ready() 只挡得住下一次取 store」）。丢掉这一次重确认会让
 * 「关库后仍被读到」从「返回空列表」变成「抛错 → internal 信封」，那是行为变更。
 */
export interface EndpointCtx {
  readonly signal?: AbortSignal
  readonly store: ReaderStore
  readonly ready: () => ReaderStore | undefined
  readonly config: Config
  readonly log: (message: string) => void
  readonly refreshNow: (options?: { force?: boolean; signal?: AbortSignal; feedId?: string }) => Promise<RefreshRun>
  readonly lastRefreshCompletedAt: () => number | undefined
  readonly searchItems: ReturnType<typeof createSearch>['run']
  readonly settings: SettingsControl
  readonly rsshubSettings: RsshubSettingsControl
  readonly sourcePack: SourcePackControl
  readonly fetchImpl: typeof fetchFeed
  readonly fetchArticleImpl: typeof fetchArticle
  readonly articleAttempts: Map<string, number>
  readonly backfillInFlight: Set<string>
  readonly loadCatalog: CatalogLoader
  readonly lookupRadarRules: RadarLookup
  readonly loadWeeklyTests: WeeklyTestsLoader
  readonly translateProber: TranslateProber
  readonly probeFeeds: ProbeFeeds
  readonly translateServices: () => TranslateServices
  readonly translateDeadlineMs: number
}

/**
 * 账目的**视野**：显示窗（收窄 unread / perFeedUnread）+ 读者本地「今天」的起点
 * （只在给了它时算 `unreadSplit`，见 R1 04 的 spec 决策 16 / 17）。
 *
 * 两者都是**可选**且互相独立：不带窗口 = 全量账；不带 todayFrom = 回包没有拆分。
 * 它们必须一起取自 `defineEndpoint` 的**那一次**解析（R1 02 决策 21 / ADR-0003）——
 * dispatch 若能为了拿字段再 `safeParse` 一遍，就有了第二个裁决者。
 */
export interface AccountFrame {
  readonly window?: DisplayWindowBounds
  readonly todayFrom?: string
}

/**
 * 一次端点调用的**解析回执**：回包 + 合并账目要用的视野。
 *
 * 视野必须取自 `defineEndpoint` 的**那一次**解析（R1 02 决策 21 / ADR-0003）。
 * 如果 dispatch 为了拿窗口再 `safeParse` 一遍，就有了第二个裁决者；如果 handler 自己算账，
 * overview 与写端点就会各有一份口径 —— 本票要收敛掉的正是后者。所以把「同一份解析结果里的
 * 窗口与今天起点」显式交回分发核，而不是让它去翻原始 payload。
 */
export interface EndpointOutcome<T = unknown> {
  readonly result: RpcResult<T>
  /** 解析后的账目视野；缺省 = 全量账、无拆分（不带窗口的旧请求）。 */
  readonly accountFrame?: AccountFrame
}

/**
 * 一个端点的声明。
 *
 * `carriesAccount`：该端点的回包是否**必须**并入未读账（总数 + 每源）。
 * 收进声明而不是让每个 handler 自己拼：这条横切不变量原先在 5 个 case 里各写一遍
 * （`...accountOf(target)`），任一处漏掉就是「幽灵未读」——客户端拿本地增量当真相，
 * 左栏各源之和 ≠ 顶栏总数（spec §4 不变量 1）。
 *
 * `accountFrameOf`：带账端点的视野提取器（显示窗 + todayFrom），入参是**已解析**的那份值。
 * 声明成必填的约定（代码层面可选是因为非带账端点不需要）：带账却漏了它，窗口会被静默忽略、
 * 账目回全量，端点用例会立刻翻红 —— 那是这条约定唯一的守卫。
 *
 * `payload`：入参形状的**唯一**声明（`src/endpoint-payloads.ts`）。`to` 收到的已经是解析后的值，
 * 所以 handler 体内不再有 `payload as`。零入参端点写 `noPayload`（= `z.unknown()`）。
 */
/** 把对象与数组递归转为只读，避免 `z.array()` 的可变输入与客户端 `readonly T[]` 误冲突。 */
type DeepReadonly<T> =
  T extends readonly (infer U)[] ? readonly DeepReadonly<U>[]
    : T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T

export interface EndpointSpec<Reply = unknown, WireIn = unknown, Carries extends boolean = boolean> {
  readonly carriesAccount?: true
  readonly payload: ZodType<unknown>
  /** 解析失败时给调用方看的那一句话；零入参端点没有这条路径，可以省。 */
  readonly invalidMessage?: string
  readonly to: (payload: unknown, ctx: EndpointCtx) => Promise<EndpointOutcome<Reply>>
  /**
   * 仅编译期使用的双向契约核对槽（运行时恒缺席）：
   *  - `accept` 逆变校验 `EndpointPayloads[K]` 可赋给 Zod schema 的输入类型；
   *  - `carries` 不变校验 `carriesAccount: true` 与 `AccountEndpoint` 严格一一对应。
   */
  readonly __contract?: {
    readonly accept: (wire: WireIn) => void
    readonly carries: (flag: Carries) => Carries
  }
}

/**
 * 端点表的**完整形状**：每个名字的回包、入参、带账标记均来自 `src/endpoint-contract.ts`。
 *
 * 任一项的回包缺字段、入参形状与 `EndpointPayloads[K]` 失配、或 `carriesAccount: true`
 * 与 `AccountEndpoint` 不一致，都会在这里变成编译错误。
 */
export type EndpointTable = {
  [K in Endpoint]: EndpointSpec<EndpointReplies[K], EndpointPayloads[K], K extends AccountEndpoint ? true : false>
}

/**
 * 端点声明的构造器：把「解析一次」收在这里，`ENDPOINTS` 的每一项都经它声明。
 *
 * 为什么不在 `createDispatch` 里解析：dispatch 拿到的 `spec.to` 是**擦除过类型**的
 * `(payload: unknown) => …`。要在那里解析，handler 就得重新接回 `unknown` 再 cast 一遍 ——
 * 正是阶段 5 要消灭的东西。工厂闭包保留 `Out` / `In`，handler 拿到的是已解析的类型。
 *
 * 失败信封只有一种：`bad-request` + 端点自己的中文文案 + `details.issues`（字段路径与
 * issue code，不含原始值 —— 日志与测试要能定位「哪个字段」，不该把用户输入抄进回包）。
 */
/**
 * 从 handler 的返回类型里取出 `ok` 的值类型。
 *
 * 为什么让 `F` 是**整个函数类型**而不是 `(input) => Promise<RpcResult<T>>`：后者在 TS 里会把
 * 多个 `ok({...})` 分支按**第一个**返回推断成 T，第二个分支立刻翻红（实测：markRead / article /
 * addFeed 都撞上）。`F extends (…) => Promise<unknown>` 保留函数表达式的联合返回类型，
 * 再在类型层把 `ok` 分支分配出来。
 */
type ReplyOf<F> = F extends (...args: never[]) => Promise<infer R>
  ? (R extends { readonly ok: true; readonly value: infer T } ? T : never)
  : never

export function defineEndpoint<Out, In, F extends (input: Out, ctx: EndpointCtx) => Promise<unknown>>(spec: {
  readonly carriesAccount: true
  readonly payload: ZodType<Out, In>
  readonly invalidMessage?: string
  /** 带账端点必须声明：从**已解析**的入参里取账目视野（见 EndpointOutcome 的注释）。 */
  readonly accountFrameOf: (input: Out) => AccountFrame
  readonly to: F
}): EndpointSpec<ReplyOf<F>, DeepReadonly<In>, true>
export function defineEndpoint<Out, In, F extends (input: Out, ctx: EndpointCtx) => Promise<unknown>>(spec: {
  readonly carriesAccount?: undefined
  readonly payload: ZodType<Out, In>
  readonly invalidMessage?: string
  readonly to: F
}): EndpointSpec<ReplyOf<F>, DeepReadonly<In>, false>
export function defineEndpoint<Out, In, F extends (input: Out, ctx: EndpointCtx) => Promise<unknown>>(spec: {
  readonly carriesAccount?: true
  readonly payload: ZodType<Out, In>
  readonly invalidMessage?: string
  readonly accountFrameOf?: (input: Out) => AccountFrame
  readonly to: F
}): EndpointSpec<ReplyOf<F>, DeepReadonly<In>, true> | EndpointSpec<ReplyOf<F>, DeepReadonly<In>, false> {
  return {
    ...(spec.carriesAccount === true ? { carriesAccount: true as const } : {}),
    payload: spec.payload,
    ...(spec.invalidMessage === undefined ? {} : { invalidMessage: spec.invalidMessage }),
    to: async (raw, ctx) => {
      const parsed = spec.payload.safeParse(raw)
      if (!parsed.success) {
        return {
          result: fail('bad-request', spec.invalidMessage ?? '入参无效', {
            issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), code: issue.code })),
          }),
        }
      }
      const result = await spec.to(parsed.data, ctx) as RpcResult<ReplyOf<F>>
      // 账目视野与回包来自**同一次** safeParse 的 parsed.data：没有第二遍解析，也没有 handler 自算。
      return spec.accountFrameOf === undefined
        ? { result }
        : { result, accountFrame: spec.accountFrameOf(parsed.data) }
    },
  }
}
