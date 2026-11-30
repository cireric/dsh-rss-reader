/**
 * 精选源包的两个端点（2026-11-30 从 endpoints.ts 拆出，纯搬家）。
 *
 * 只依赖 source-pack 控制器（经 EndpointCtx 注入）；零辅助函数、零模块级状态。
 */
import { defineEndpoint, type EndpointTable } from './endpoint-spec.js'
import { noPayload, saveSourcePackPayload } from './endpoint-payloads.js'
import { fail, ok } from './shared.js'

const SOURCE_PACK_IMPL = {
  /**
   * 精选源包的**只读**快照（R15 08）：条目 + 内置快照元信息（采集日 / 条数）+ 读侧告警。
   *
   * 首次打开（第一次调它）可能触发种子初始化并落盘 —— 语义在 source-pack.ts，端点只转发。
   */
  sourcePack: defineEndpoint({
    payload: noPayload,
    to: async (_input, ctx) => {
      if (ctx.sourcePack === undefined) return fail('not-ready', '精选源包服务尚未就绪')
      return ok({ sourcePack: ctx.sourcePack.snapshot() })
    },
  }),

  /**
   * 精选源包的**写**端点（R15 08）：整份替换（与 saveViewPreferences 同型）。
   *
   * 坏项逐条丢弃并回 `warning`；只有写盘失败才整次失败 —— 用户要采取的动作不同
   *（改输入 vs 查磁盘 / 权限）。`restoreSeed` 只补缺失 URL，不清用户自己的条目。
   */
  saveSourcePack: defineEndpoint({
    payload: saveSourcePackPayload,
    invalidMessage: 'saveSourcePack 需要 entries（数组）',
    to: async (input, ctx) => {
      if (ctx.sourcePack === undefined) return fail('not-ready', '精选源包服务尚未就绪')
      const outcome = ctx.sourcePack.save(
        input.entries,
        input.restoreSeed === true ? { restoreSeed: true } : undefined,
      )
      if (!outcome.ok) return fail('write-failed', outcome.message)
      return ok({ sourcePack: outcome.snapshot, dropped: outcome.dropped, restored: outcome.restored })
    },
  }),
}

export const SOURCE_PACK_ENDPOINTS: Pick<EndpointTable, 'sourcePack' | 'saveSourcePack'> = SOURCE_PACK_IMPL
