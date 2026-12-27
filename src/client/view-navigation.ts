/**
 * 视图切换、有界返回栈与正文滚动记忆的单一深模块（R16 03 / R16 04 / ADR-0013）。
 *
 * 为什么合并到一处：过去「当前视图」「返回栈」「离开探索清空探索状态」「正文滚动记忆」
 * 散落在 `return-stack.ts`、`store.ts` 全局 `set()` 钩子、`list-actions.ts` 与四个动作域里，
 * 任一入口漏调清理就会留下脏 `explore`、悬空返回栈或过期滚动位置。收口后，所有视图迁移
 * 只能经过本模块的 `commitTransition`，于是：
 *  - `explore` 永不入返回栈（D14），且凡是离开 `explore` 的迁移必然清空 `explore`；
 *  - 返回栈最多 5 层，超出丢最早的一层，空栈兜底回列表且不制造新条目；
 *  - 正文滚动记忆按 store 实例私有保存，离开正文 / 换篇 / 切作用域 / 卸载面板共用同一清空出口；
 *  - 「非阅读视图」集合与返回按钮文案也只在这里定义，避免视图清单与文案各存两份。
 */
import type { ExploreState, StateSlice } from './store.js'

/** 可以出现在返回栈里的视图。`explore` 永不入栈（D14 / ADR-0013）。 */
export type ReturnView = 'list' | 'article' | 'feeds' | 'settings' | 'sourcePack'

/** 阅读器主栏的六种视图。 */
export type ReaderView = ReturnView | 'explore'

/** 进入时压入来源视图、再按同一入口即弹栈的三种管理页。 */
export type ManagementView = Extract<ReturnView, 'feeds' | 'settings' | 'sourcePack'>

/**
 * 正文滚动记忆（R16 04）：只在本会话内存里存在，不是 ReaderState 的一部分。
 *
 * `top` 是离开那一刻的像素位置（立即恢复用），`ratio` 是同一位置的比例（图片懒加载把内容
 * 撑高之后按它补正 —— 像素会指向另一段文字，比例才跟着内容伸缩）。`contentVersion` 缺失
 * 表示正文处于回退态：回退内容没有版本，但仍要按 `itemId` 恢复位置。
 */
export interface ArticleScrollMemory {
  readonly itemId: string
  readonly contentVersion: string | undefined
  readonly top: number
  readonly ratio: number
}

export interface ViewNavigationHost {
  get: () => StateSlice<'explore' | 'returnStack' | 'view'>
  set: (patch: Partial<StateSlice<'article' | 'explore' | 'returnStack' | 'view'>>) => void
}

/** 有界返回栈的上限：超出时丢掉**最早**的一层（spec §4.2）。 */
const RETURN_STACK_LIMIT = 5

/**
 * 压入一层来源视图，返回新栈（不改原数组）。
 *
 * 超出上限时丢最早的一层，而不是丢最新的一层：最新的一层是「刚才从哪儿来」，
 * 丢掉它会让最近一次返回立刻错位；最早的上下文在 5 层之后本来也已经超出读者记忆。
 * 注意这不是去重集合：同一视图可以在不同层级重复出现（历史就是历史），
 * 「已在该视图时再按同一入口 = 弹栈」由 `enterManagement` 负责。
 */
function pushReturn(stack: readonly ReturnView[], view: ReturnView): ReturnView[] {
  const next = [...stack, view]
  return next.length > RETURN_STACK_LIMIT ? next.slice(next.length - RETURN_STACK_LIMIT) : next
}

/** 弹一层：返回目标视图与剩余栈。空栈兜底回列表，且不制造新条目。 */
function popReturn(stack: readonly ReturnView[]): { view: ReturnView; stack: ReturnView[] } {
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
function backLabelOf(stack: readonly ReturnView[]): string {
  return RETURN_LABELS[stack[stack.length - 1] ?? 'list']
}

/**
 * 「非阅读视图」：这些视图里阅读键（j/k/空格/g/G/d/u…）一律不接管，只留帮助 / 订阅管理 / 返回。
 *
 * 与键盘路由层共享同一处定义：加一种管理视图时不必在开关表外再维护一份平行集合。
 */
export function isNonReadingView(view: ReaderView): boolean {
  return view === 'feeds' || view === 'settings' || view === 'explore' || view === 'sourcePack'
}

export function createViewNavigation(host: ViewNavigationHost) {
  const { get, set } = host

  /**
   * 正文滚动记忆（R16 04）：**刻意停在模块实例闭包内**，不进 React state、不落盘。
   *
   * 为什么不进 state：滚动事件一秒几十次，进 state 等于每帧重渲染整个阅读器，而界面没有任何
   * 一处读它。为什么**必须**在滚动监听里持续记、而不是卸载时量一次：卸载 cleanup 量的是已经
   * 脱离文档的节点，scrollHeight / clientHeight 都是 0，比例会变成 0（阅读进度写入恒 0 的同一个坑）。
   */
  let articleScroll: ArticleScrollMemory | undefined

  /** 记录正文滚动位置（只有滚动监听该调它）。 */
  const rememberArticleScroll = (itemId: string, contentVersion: string | undefined, top: number, ratio: number): void => {
    if (!Number.isFinite(top) || top < 0) return
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) return
    articleScroll = { itemId, contentVersion, top, ratio }
  }

  /** 读正文滚动记忆：itemId 与 contentVersion 都相同才算命中（两个 undefined 也按严格相等匹配）。 */
  const articleScrollFor = (itemId: string, contentVersion: string | undefined): ArticleScrollMemory | undefined => {
    const saved = articleScroll
    if (saved === undefined) return undefined
    if (saved.itemId !== itemId || saved.contentVersion !== contentVersion) return undefined
    return saved
  }

  /**
   * 丢弃正文滚动记忆（R16 04 的**唯一**清空出口）。
   *
   * 调用点：closeArticleView、leaveForNewScope、openArticle / stepArticle 换篇、
   * flushViewMemory（面板卸载）。离开那个上下文之后，旧位置不再指向读者看到的内容；
   * 留着只会让下一次打开从半截开始。
   */
  const clearArticleScroll = (): void => { articleScroll = undefined }

  /**
   * 所有视图切换的唯一提交出口：确保「离开 explore 即清空 explore」（D14）在迁移点本身成立，
   * 而不是靠 store 全局 `set()` 里藏一条副作用钩子兜底。
   */
  const commitTransition = (
    nextView: ReaderView,
    patch: Partial<StateSlice<'article' | 'explore' | 'returnStack'>> = {},
  ): void => {
    const leavingExplore = get().view === 'explore' && nextView !== 'explore'
    set({
      ...patch,
      view: nextView,
      ...(leavingExplore ? { explore: undefined } : {}),
    })
  }

  /**
   * 弹一次返回栈：所有返回入口（Esc / 页内返回按钮 / 再按一次入口键 / 探索 `b` 键）共用这一处。
   *
   * 空栈兜底回列表，且**不**把 list 压回去：否则「列表 → 订阅 → 返回 → 返回」会多出一层
   * 不可达的旧历史，下一次进入管理页的返回目标会莫名其妙地变成列表。
   */
  const goBack = (): void => {
    const outcome = popReturn(get().returnStack)
    commitTransition(outcome.view, { returnStack: outcome.stack })
  }

  /**
   * 进入管理页的统一入口（spec §4.2）：三个 push 入口都走它，别各写一份 set({ view })。
   *
   * 三条规则在这里收口：
   *  ① 已在该视图时再按同一入口 = 弹栈（旧的 toggle 语义，现在与返回共用一条路径）；
   *  ② 从探索进入不压栈 —— 探索离开即丢弃（D14），压进去的返回目标只会是空白主栏；
   *  ③ 从探索进入时，若栈顶恰好就是这个目标（探索的来处），弹掉它：留下就是自指的一层，
   *     返回会原地不动（`feeds → 探索 → F` 这条真实出口）。
   *
   * @returns 是否真的进入了目标视图（false = 刚才那一下是弹栈，调用方不要再触发取数）
   */
  const enterManagement = (target: ManagementView): boolean => {
    const current = get()
    if (current.view === target) { goBack(); return false }
    if (current.view === 'explore') {
      const stack = current.returnStack[current.returnStack.length - 1] === target
        ? current.returnStack.slice(0, -1)
        : current.returnStack
      commitTransition(target, { returnStack: stack })
    } else {
      commitTransition(target, { returnStack: pushReturn(current.returnStack, current.view) })
    }
    return true
  }

  /**
   * 进入探索：压入**进入时所在的来源视图**，探索自身永不入栈（D14 / R16 08）。
   * 已在探索时返回 false，避免调用方重复发起首屏目录取数。
   */
  const enterExplore = (initialExplore: ExploreState): boolean => {
    const from = get().view
    if (from === 'explore') return false
    commitTransition('explore', {
      explore: initialExplore,
      returnStack: pushReturn(get().returnStack, from),
    })
    return true
  }

  /**
   * 切作用域 / 提交搜索时退出临时呈现视图并清返回栈（R11 01 / R16 03 / R16 04）。
   *
   * 病象：正在看正文或停在管理页时点左栏、切过滤、切档或搜索，右栏仍停在旧视图 / 旧文章，
   * 读者看到的是「作用域变了、内容却没变」。
   *
   * - 正文：一并清 `article`，防止在途正文回包命中 `article.itemId` 守卫把旧文章画回来；
   * - 管理页 / 探索：回列表并清返回栈（探索由 `commitTransition` 一并清空 `explore`）；
   * - 已在列表但仍留着栈：只清返回栈，没有栈时不制造一次空 `set`。
   */
  const leaveForNewScope = (): void => {
    clearArticleScroll()
    const view = get().view
    if (view === 'article') commitTransition('list', { article: undefined, returnStack: [] })
    else if (view === 'feeds' || view === 'settings' || view === 'explore' || view === 'sourcePack') commitTransition('list', { returnStack: [] })
    else if (get().returnStack.length > 0) set({ returnStack: [] })
  }

  /** 打开正文视图。已在正文时直接返回，避免重复发一次仅含 `view: 'article'` 的无谓写入。 */
  const openArticleView = (): void => {
    if (get().view === 'article') return
    commitTransition('article')
  }

  /**
   * 关闭正文回列表：丢弃正文滚动记忆，但保留 `article`（阅读进度卸载落盘仍读它）
   * 且不弹 `returnStack`（正文是阅读面，不是管理页）。
   */
  const closeArticleView = (): void => {
    clearArticleScroll()
    commitTransition('list')
  }

  /** 当前返回按钮该显示的文案（读实时 `returnStack`）。 */
  const backLabel = (): string => backLabelOf(get().returnStack)

  return {
    goBack,
    enterManagement,
    enterExplore,
    leaveForNewScope,
    openArticleView,
    closeArticleView,
    rememberArticleScroll,
    articleScrollFor,
    clearArticleScroll,
    backLabel,
  }
}

export type ViewNavigation = ReturnType<typeof createViewNavigation>
