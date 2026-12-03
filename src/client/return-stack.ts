/**
 * 有界返回栈（R16 03 / ADR-0013）。
 *
 * 为什么单独成模块：`view` 是六值扁平枚举，进入订阅 / 设置 / 精选源时过去只记住「回列表」。
 * ADR-0013 改记来源视图，但把「最多 5 层」和「空栈兜底」写进 store 的 set 里会让边界判据
 * 出现第二份实现 —— 这里只有数据规则，store 只调用。
 *
 * 为什么 `explore` 不在这套类型里：探索状态离开即丢弃（D14），把它作为返回目标只会落到
 * 一块没有内容的主栏。类型层面就不给它进入返回栈的机会，比在 store 里靠注释守更可靠；
 * 进入探索压的是**来源视图**（R16 08），那仍然是本表里的合法值。
 * 注意这**不是**去重集合：同一视图可以在不同层级重复出现（历史就是历史），
 * 「已在该视图时再按同一入口 = 弹栈」由 store 的 `enterManagementView` 负责。
 */

/** 可以出现在返回栈里的视图。`explore` 永不入栈（D14 / ADR-0013）。 */
export type ReturnView = 'list' | 'article' | 'feeds' | 'settings' | 'sourcePack'

/** 有界返回栈的上限：超出时丢掉**最早**的一层（spec §4.2）。 */
export const RETURN_STACK_LIMIT = 5

/**
 * 压入一层来源视图，返回新栈（不改原数组）。
 *
 * 超出上限时丢最早的一层，而不是丢最新的一层：最新的一层是「刚才从哪儿来」，
 * 丢掉它会让最近一次返回立刻错位；最早的上下文在 5 层之后本来也已经超出读者记忆。
 */
export function pushReturn(stack: readonly ReturnView[], view: ReturnView): ReturnView[] {
  const next = [...stack, view]
  return next.length > RETURN_STACK_LIMIT ? next.slice(next.length - RETURN_STACK_LIMIT) : next
}

/** 弹一层：返回目标视图与剩余栈。空栈兜底回列表，且不制造新条目。 */
export function popReturn(stack: readonly ReturnView[]): { view: ReturnView; stack: ReturnView[] } {
  const view = stack[stack.length - 1]
  if (view === undefined) return { view: 'list', stack: [] }
  return { view, stack: stack.slice(0, -1) }
}

/**
 * 返回按钮文案：按**弹栈目标**写，不写「返回上一页」这种读者无法预期目的地的措辞。
 *
 * 探索不在表里 —— 它也永远不会是弹栈目标；任何调用方都不该在这里补一个「返回探索」的分支。
 */
const RETURN_LABELS: Record<ReturnView, string> = {
  article: '← 返回正文（Esc）',
  feeds: '← 返回订阅（Esc）',
  settings: '← 返回设置（Esc）',
  sourcePack: '← 返回精选源（Esc）',
  list: '← 返回列表（Esc）',
}

/** 当前返回按钮该写什么（栈顶 = 这一次返回会去的地方；空栈 = 列表兜底）。 */
export function backLabelOf(stack: readonly ReturnView[]): string {
  return RETURN_LABELS[stack[stack.length - 1] ?? 'list']
}
