/**
 * 翻译用量的解析与累计（TR-03）。
 *
 * 为什么单独成文件：宿主从 LLM 流里读、客户端从回包（成功值或失败信封 details）里读，
 * 两处必须是**同一份**「认不出就当没有」的判据。各写一份校验，迟早一边放过负数、
 * 一边放过字符串，而界面上没人看得出来 —— 那正是「不编造数据」要防的静默分家。
 *
 * 纯函数、零 node 依赖：客户端 bundle 也要 import。
 */
import type { TranslateUsage } from './shared.js'

/** 非负有限数才认；其余（负数 / NaN / Infinity / 字符串 / 缺省）一律 undefined。 */
function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * 一块 `usage`（或失败信封 details.usage）→ 本仓库认得的用量；认不出就是 undefined。
 *
 * 显式带了缓存字段却不是合法数 ⇒ **整份不认**：一半可信一半不可信的用量无法解释，
 * 按「没有」处理比挑着显示更诚实（TR-03 §4.1「形状不合法当作没有 usage」）。
 */
export function parseTranslateUsage(value: unknown): TranslateUsage | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as {
    readonly inputTokens?: unknown
    readonly outputTokens?: unknown
    readonly cacheReadTokens?: unknown
    readonly cacheWriteTokens?: unknown
  }
  const inputTokens = countOf(record.inputTokens)
  const outputTokens = countOf(record.outputTokens)
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const cacheReadTokens = record.cacheReadTokens === undefined ? undefined : countOf(record.cacheReadTokens)
  if (record.cacheReadTokens !== undefined && cacheReadTokens === undefined) return undefined
  const cacheWriteTokens = record.cacheWriteTokens === undefined ? undefined : countOf(record.cacheWriteTokens)
  if (record.cacheWriteTokens !== undefined && cacheWriteTokens === undefined) return undefined
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
  }
}

/** 一批的用量增量（成功回包或失败信封 details 都能读）。 */
export interface TranslateUsageDelta {
  readonly usage?: TranslateUsage
  readonly durationMs?: number
}

/** 从任意「带 usage / durationMs 的对象」（回包值、RpcError.details）读出一批的增量。 */
export function translateUsageDeltaOf(source: unknown): TranslateUsageDelta {
  if (typeof source !== 'object' || source === null) return {}
  const record = source as { readonly usage?: unknown; readonly durationMs?: unknown }
  const usage = parseTranslateUsage(record.usage)
  // 墙钟时长：同样只认非负有限数（0 合法：瞬时回包也是真实测量）。
  const durationMs = countOf(record.durationMs)
  return {
    ...(usage === undefined ? {} : { usage }),
    ...(durationMs === undefined ? {} : { durationMs }),
  }
}

/**
 * 一条译文条目的累计用量（TR-03 §4.2）。
 *
 * 与 `blocks` / `models` 同生命周期：挂在 `TranslationEntry` 上，重译建新条目即清零，
 * 换篇 / 刷新面板随条目一起消失。它**不是**账目 —— 不落库、不跨篇累计（GLOSSARY「翻译用量」）。
 */
export interface TranslateUsageTotals {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly durationMs: number
  /** 已结算批数（成功或失败都算）；0 = 首批还在飞，界面不显示 token 部分。 */
  readonly batches: number
  /** 是否至少有一批真的带回过 usage；false 且 batches ≥ 1 ⇒「用量未知」而不是 0。 */
  readonly reported: boolean
}

export const EMPTY_TRANSLATE_USAGE: TranslateUsageTotals = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  durationMs: 0,
  batches: 0,
  reported: false,
}

/** 一批结算后累加。失败批也累（TR-03 拍板 A）：流已结束的失败同样是真实花费。 */
export function addBatchUsage(totals: TranslateUsageTotals, delta: TranslateUsageDelta): TranslateUsageTotals {
  const usage = delta.usage
  return {
    inputTokens: totals.inputTokens + (usage?.inputTokens ?? 0),
    outputTokens: totals.outputTokens + (usage?.outputTokens ?? 0),
    cacheReadTokens: totals.cacheReadTokens + (usage?.cacheReadTokens ?? 0),
    cacheWriteTokens: totals.cacheWriteTokens + (usage?.cacheWriteTokens ?? 0),
    durationMs: totals.durationMs + (delta.durationMs ?? 0),
    batches: totals.batches + 1,
    reported: totals.reported || usage !== undefined,
  }
}
