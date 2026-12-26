/**
 * 六个动作共用的「乐观 → RPC → 覆盖 / 回滚」管线（2026-10-16 C3 收拢）。
 *
 * 收拢前的三处不一致（两轮体检都没抓全，最终逐行 read 出来的）：
 *  ① 失败策略分裂 —— toggleStar / toggleKeepUnread / toggleRead 失败回滚乐观态，
 *     markRead / markAllRead / undoMarkAll 失败只进 error 条、界面留在乐观态；
 *  ② toggleStar / toggleKeepUnread 把 `await callRpc(...)` 的回包整个丢掉，
 *     而回包里带着宿主按全量表算出的 unread / perFeedUnread（分发核按 carriesAccount 合并）；
 *  ③ 于是「乐观 → 覆盖 → 失败」的判据散在 6 处注释里，没有一处能对照出全貌。
 *
 * 2026-10-16 产品拍板：六个动作失败**统一回滚**（失败 = 动作没发生，界面回到按下前）。
 *
 * 不变量（全部收在本文件；store 侧动作只保留守卫与载荷组装）：
 *
 *  ① **账目的口径只有宿主回包一份** —— 成功路径一律 applyAccount 整体覆盖，客户端不从
 *     items 派生 unread / perFeedUnread（截断视图当真相 ⇒ 幽灵未读，任务 9 实测；
 *     详细推导仍在 src/client/list-actions.ts 的 applyAccount 头注释，那是这条不变量的家）。
 *  ② **失败统一回滚，回滚用按下时刻的快照**而不是「反向增量」：夹取过 0 的减量
 *     （Math.max(0, n-1) 实际减了 0）没法用 +1 精确还原；快照把 optimistic 触碰过的
 *     每个字段恢复到按下那一刻的值，与夹取无关。
 *  ③ **回滚只恢复本动作触碰的字段**。并发窗口内另一个在飞动作若也改了同一字段，
 *     先失败者的恢复会盖掉它的乐观态 —— 分两类如实声明：
 *     · **账目**（unread / perFeedUnread）：任一成功回包整体覆盖自愈（六端点全 carriesAccount）；
 *     · **条目字段**（readAt / starred / keptUnread）：**不自愈**，要等下一次 overview 才与宿主
 *       一致（源码 trace 推导，未实测复现；三条件同立才触发：两动作在飞 + 交集条目 + 先失败
 *       后成功）。要消除就全面改 CAS 式回滚（恢复前比对「现值 === 本动作写入的乐观值」，
 *       约 3 行/动作）——已记入 HANDOFF 候选，单飞场景无差别，本轮不为低概率路径加复杂度。
 *     例外：undo 条带**身份 CAS**（见 undoMarkAll 的 rollback）—— 撤销条是单槽资源，
 *     被并发更晚的 A 盖写后，旧 batch 的恢复会把别人的条目盖回来。
 *  ④ **回包里的动作结果字段（starred / changed / itemId）刻意不落地**：乐观翻转已是
 *     本地真相，「翻转是否成功」由失败回滚保证；回包要纠正的是账目，不是动作本身。
 *
 * 动作 × 行为表（判据之家；tests/client-bundle.test.mjs 按此表钉用例与变异）：
 *
 *   动作               乐观更新                    成功                    失败（统一回滚）
 *   markRead           readAt + 账目减             applyAccount            readAt/账目回快照
 *   toggleStar         starred 翻转                applyAccount            starred 回按下前
 *   toggleKeepUnread   keptUnread 翻转             applyAccount            keptUnread 回按下前
 *   toggleRead（标读）  = markRead                  =                       =
 *   toggleRead（撤销）  readAt 清 + 账目加          applyAccount            readAt/账目回快照
 *   markAllRead        批量 readAt + 账目减 + undo  applyAccount（undo 留） 全部回快照 + undo 条撤掉
 *   undoMarkAll        批量 readAt 清 + 角标加     applyAccount（undo 清） 全部回快照 + undo 条恢复并重新武装
 *
 * 纯 Node ESM、不碰 DOM：单测经 tests/client-bundle.test.mjs 加载 lib/client.js 产物驱动。
 */
import type { Endpoint } from '../shared.js'
import type {
  AccountActionPayloads, AccountEndpoint, EndpointWireReply, RpcPayloadArgs,
} from '../endpoint-contract.js'
import type { UnreadAccount } from '../unread.js'
import type { DisplayWindowRange } from '../display-window.js'
import type { DisplayWindowRequest } from './window-control.js'

/** 管线的一格动作：守卫与载荷组装完之后，交给 run 的三步（判别联合让分发无需断言）。 */
export type MirrorAction = {
  [K in AccountEndpoint]: {
    /** 打到哪个端点（只允许带账端点：这六个动作都要回未读账） */
    endpoint: K
    /**
     * 动作自己的业务载荷。显示窗字段**不在这里手写**：由 deps.windowRequest() 在发请求前并入
     * （R1-03 的「窗随账走」唯一接缝，见下面 run 的注释）。
     */
    payload: AccountActionPayloads[K]
    /** 按下即应用（RPC 发出前同步调用）：手感先行，界面先动。闭包捕获的必须是按下前的值。 */
    optimistic(): void
    /** 失败时把 optimistic 触碰过的每一处恢复到按下时刻（快照在动作体内捕获）。 */
    rollback(): void
  }
}[AccountEndpoint]

export interface AccountMirrorDeps {
  callRpc: <K extends Endpoint>(endpoint: K, ...args: RpcPayloadArgs<K>) => Promise<EndpointWireReply<K>>
  /**
   * 发请求那一刻的档位 + wire 字段（**唯一构造器**在 src/client/window-control.ts，由列表域注入）。
   *
   * 为什么由镜像统一装饰而不是各动作自己拼：四个带账动作（markRead / unmarkRead / toggleStar /
   * toggleKeepUnread，以及 A 的 markAllRead / undo 这两个同端点变体）如果各写一遍，总有一个会
   * 漏带窗口，表现是「标一次读，左栏角标被打回全量」。窗口在发请求那一刻取，与乐观更新同一时刻。
   *
   * 为什么连档位一起取（R1 评审 P1）：回包要按「发请求时的档位」落账。回包晚到时界面可能已经
   * 切到别的档位，此时这份账属于旧窗口，不能拿来填新窗口的顶栏与角标。
   */
  windowRequest: () => DisplayWindowRequest
  /**
   * 回包整体覆盖账目 —— list-actions.ts 的 applyAccount 原样传入，不变量注释仍在它头上。
   * `window` = 发请求那一刻的档位；与当前档位不一致时 applyAccount 会整份丢弃。
   */
  applyAccount: (account: UnreadAccount, window: DisplayWindowRange) => void
  /** 错误可见（AGENTS.md 禁空 catch）：store 侧转成 error 通知，由统一浮层说出来。 */
  fail: (failure: unknown) => void
}

/** 回包的上位形状：账目 + 动作结果（`changed` / 范围标读的 `ids`，ADR-0008）。 */
type MirrorReply = UnreadAccount & { readonly changed?: number; readonly ids?: readonly string[] }

export function createAccountMirror(deps: AccountMirrorDeps): {
  run(action: MirrorAction): Promise<MirrorReply | undefined>
} {
  return {
    /**
     * @returns 宿主回包（账目 + 动作结果）；失败回 undefined。
     * 既有调用方全都忽略返回值；A 的范围路径要拿 `ids` 武装撤销条（ADR-0008）。
     */
    async run(action: MirrorAction): Promise<MirrorReply | undefined> {
      action.optimistic()
      // 窗随账走（R1-03）：五个带账端点共用同一份窗口字段。全部档位时载荷只有
      // `todayFrom`（R1 04 起，用于回包的未读三联拆分）—— 旧宿主忽略这个未知字段，旧行为不变
      // 由构造器一处保证，而不是靠调用方各判一次档位。
      //
      // 档位在**发请求前**取（R1 评审 P1）：回包成功时把它交给 applyAccount，由后者判断这份账
      // 是否仍属于当前窗口。不能在回包到达后再读 state.displayWindow —— 那会把旧窗口的账挂到新窗口。
      const request = deps.windowRequest()
      try {
        // 成功 = 以宿主回包为准整体覆盖账目（不变量 ①）；动作结果字段不落地（不变量 ④）。
        // 唯一例外是范围标读的 `ids`：它由调用方取走用于撤销条（不写进 state，故不违反 ④）。
        let reply: MirrorReply
        switch (action.endpoint) {
          case 'markRead':
            reply = await deps.callRpc('markRead', { ...action.payload, ...request.payload })
            break
          case 'unmarkRead':
            reply = await deps.callRpc('unmarkRead', { ...action.payload, ...request.payload })
            break
          case 'cleanup':
            reply = await deps.callRpc('cleanup', { ...action.payload, ...request.payload })
            break
          case 'toggleKeepUnread':
            reply = await deps.callRpc('toggleKeepUnread', { ...action.payload, ...request.payload })
            break
          case 'toggleStar':
            reply = await deps.callRpc('toggleStar', { ...action.payload, ...request.payload })
            break
        }
        deps.applyAccount(reply, request.window)
        return reply
      } catch (failure) {
        // 失败 = 动作没发生（2026-10-16 拍板）：先回滚，错误再发通知 ——
        // 顺序不能反，面板渲染 error 不依赖回滚，但「报错的同时界面还是乐观态」自相矛盾。
        action.rollback()
        deps.fail(failure)
        return undefined
      }
    },
  }
}
