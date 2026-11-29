/**
 * 通知队列的纯逻辑（FR-03 01）。
 *
 * 为什么把「入队 / 合并 / 上限」放在这里而不是 store 里：它们是**可枚举的决策**，
 * 每一条都能在没有时钟、没有 React、没有 DOM 的情况下断言；store 只负责把结果落到
 * state 并管理定时器。这样「同文案合并」「丢最旧」「上限 3」不再和副作用缠在一起，
 * 变异门槛也能直接把这几个判据逐条改坏。
 *
 * 类型与常量按 spec §4.1 的形状：id 是自增整数（同一条合并后身份不变），
 * enqueuedAt 是计时起点，deadline 是到期时刻（合并 / 暂停 / 恢复时改写）。
 */
export type NoticeLevel = 'success' | 'info' | 'error'

export interface Notice {
  readonly id: number
  readonly level: NoticeLevel
  readonly message: string
  /** 入队时刻（epoch ms）。合并时重置；计时起点。 */
  enqueuedAt: number
  /** 到期时刻（epoch ms）。合并 / 暂停 / 恢复时改写。 */
  deadline: number
}

/** D16：条数不设配置。只在 10 秒内连续多动作时可见，改这个常量一次解决所有人。 */
export const NOTICE_MAX = 3

export interface NoticeEnqueueOutcome {
  readonly notices: readonly Notice[]
  readonly nextId: number
  /** 被同 level + 同 message 合并的旧条目 id；undefined = 本次新增了条目。 */
  readonly mergedId: number | undefined
  /** 因超过 NOTICE_MAX 被丢掉的队首 id（旧→新）。调用方据此清掉对应定时器。 */
  readonly droppedIds: readonly number[]
}

/**
 * 新通知入队：同 level + 同 message 合并（复用 id、刷新计时、移到队尾），
 * 否则分配新 id 入队尾；随后收敛到 NOTICE_MAX，超出时丢**队首（最旧）**。
 *
 * 纯函数：不做定时器、不改入参数组；调用方拿 droppedIds / mergedId 去清旧计时器。
 */
export function enqueueNotice(
  current: readonly Notice[],
  nextId: number,
  level: NoticeLevel,
  message: string,
  now: number,
  durationMs: number,
): NoticeEnqueueOutcome {
  const existing = current.find((notice) => notice.level === level && notice.message === message)
  let notices: Notice[]
  let id: number
  if (existing !== undefined) {
    id = existing.id
    notices = [
      ...current.filter((notice) => notice.id !== existing.id),
      { ...existing, enqueuedAt: now, deadline: now + durationMs },
    ]
  } else {
    id = nextId
    notices = [...current, { id, level, message, enqueuedAt: now, deadline: now + durationMs }]
  }

  const droppedIds: number[] = []
  while (notices.length > NOTICE_MAX) {
    const dropped = notices.shift()
    if (dropped !== undefined) droppedIds.push(dropped.id)
  }

  return {
    notices,
    nextId: existing === undefined ? nextId + 1 : nextId,
    mergedId: existing?.id,
    droppedIds,
  }
}

/** 按 id 移除一条；id 不存在时返回原数组（调用方据此跳过空更新）。 */
export function removeNotice(current: readonly Notice[], id: number): readonly Notice[] {
  if (!current.some((notice) => notice.id === id)) return current
  return current.filter((notice) => notice.id !== id)
}

/** 一条通知在 now 时刻的剩余毫秒（暂停时保存它，恢复时按它重排）。取 0 下限，不产生负等待。 */
export function remainingMsOf(notice: Notice, now: number): number {
  return Math.max(0, notice.deadline - now)
}

/** 改写某条通知的到期时刻（恢复计时时用）；id 不存在时返回原数组。 */
export function withNoticeDeadline(current: readonly Notice[], id: number, deadline: number): readonly Notice[] {
  if (!current.some((notice) => notice.id === id)) return current
  return current.map((notice) => (notice.id === id ? { ...notice, deadline } : notice))
}
