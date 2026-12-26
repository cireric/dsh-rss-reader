/**
 * 导航动作（阶段 4b 票据 05 的第三切片）。
 *
 * 五个动作：selectNav / moveNavCursor / openNavCursor / toggleNav / toggleFolder。
 * 它们写 navSelection / navCursor / navVisible / foldedFolders，并在需要时经 host 的
 * persistView 记住选中；视图切换与返回栈一律交给 view-navigation。
 */
import type { NavCursor, NavSelection, ReaderStoreDeps, StateSlice } from './store.js'
import {
  navCursorKey, navRowsOf, reconcileNavOnFolderRename, reconcileNavOnRemove,
  sameNavSelection, type RemovedNavEntity,
} from './nav-model.js'

export interface NavReconcilerHost {
  get: () => StateSlice<'filter' | 'foldedFolders' | 'navCursor' | 'navSelection'>
  set: (patch: Partial<StateSlice<'filter' | 'foldedFolders' | 'navCursor' | 'navSelection'>>) => void
  persistView: () => void
}

/**
 * 导航对齐的唯一写口：feed / folder / tag 三个动作域不再各自越界写
 * `navSelection` / `navCursor` / `filter` / `foldedFolders` 或直调 `persistView`。
 */
export interface NavReconciler {
  onRemoved: (removed: RemovedNavEntity) => { readonly selectionChanged: boolean }
  onFolderRenamed: (from: string, to: string) => { readonly selectionChanged: boolean }
}

export function createNavReconciler(host: NavReconcilerHost): NavReconciler {
  const apply = (result: ReturnType<typeof reconcileNavOnRemove>): { readonly selectionChanged: boolean } => {
    if (Object.keys(result.patch).length > 0) host.set(result.patch)
    if (result.selectionChanged) host.persistView()
    return { selectionChanged: result.selectionChanged }
  }
  return {
    onRemoved: (removed) => apply(reconcileNavOnRemove(host.get(), removed)),
    onFolderRenamed: (from, to) => apply(reconcileNavOnFolderRename(host.get(), from, to)),
  }
}

export interface NavActionHost {
  // 跨域登记：filter（虚拟视图行就是过滤切换）。视图切换与返回栈由 leaveForNewScope 统一处理。
  get: () => StateSlice<'feeds' | 'foldedFolders' | 'folders' | 'navCursor' | 'navSelection' | 'navVisible' | 'search' | 'tags'>
  set: (patch: Partial<StateSlice<'filter' | 'foldedFolders' | 'navCursor' | 'navSelection' | 'navVisible'>>) => void
  reload: () => Promise<void>
  persistView: () => void
  relocateSelection: () => void
  searchActions: { reset: () => void }
  /** 虚拟视图那一行要切 filter（selectNav 的回退路径用）。 */
  setFilter: (filter: 'all' | 'unread' | 'starred') => void
  /** 切作用域前退出临时视图并清返回栈 / 正文滚动记忆（统一由 view-navigation 收口）。 */
  leaveForNewScope: () => void
}

export function createNavActions(host: NavActionHost) {
  const { get, set, reload, persistView, relocateSelection, searchActions, setFilter, leaveForNewScope } = host

  /**
   * 切导航选中（左栏点源 / 任务 6 的键位都走这里）。
   *
   * 再选中同一个源 = **取消选中**：左栏里点亮的项再点一次回到聚合视图，这条与既有
   * 「点同一项收起」的直觉一致，也让键盘路径不用再单独给一个「回到全部」的键。
   *
   * 切回虚拟视图时把 filter 归位到 'all'：否则「虚拟视图 = 某个残留过滤」会变成与 filter
   * 并存的第二套过滤状态——界面上只看得到 filter 顶栏，用户无从知道还有一层。
   */
  const selectNav = (next: NavSelection): void => {
    // 正文 / 管理页 / 探索下切源 / 文件夹 / 标签（含「再选同一个 = 取消选中」这条分支）也是切作用域：
    // 先退出临时视图并清返回栈，否则右栏会继续显示旧文章或停在管理页。
    leaveForNewScope()
    const current = get().navSelection
    const cancelled = sameNavSelection(current, next)
    if (cancelled || next.kind === 'virtual') {
      // 退出源/文件夹作用域时把光标带回「生效的那一行」：navSelection 变回 virtual、filter 归 'all'，
      // 生效的就是「全部」，光标留在刚开过的那个源/文件夹上会与左栏高亮自相矛盾。
      set({ navSelection: { kind: 'virtual' }, filter: 'all', navCursor: { kind: 'filter', filter: 'all' } })
    } else if (next.kind === 'feed') {
      set({ navSelection: next, navCursor: { kind: 'feed', feedId: next.feedId } })
    } else if (next.kind === 'folder') {
      set({ navSelection: next, navCursor: { kind: 'folder', folder: next.folder } })
    } else {
      set({ navSelection: next, navCursor: { kind: 'tag', tagId: next.tagId } })
    }
    relocateSelection()
    persistView()
    searchActions.reset()
    // 三种范围（源 / 文件夹 / 标签）都必须由宿主先筛再分页（R14）：进入 / 退出 / 切换任何
    // 一种都要重取一页。判据写成「任一侧不是虚拟视图」而不是逐个点名 —— 点名时新增一种
    // 范围（R14 的源）就会在这里被静默漏掉，症状是「界面看着切了、列表还是旧范围的过滤结果」。
    const scopeChanged = current.kind !== 'virtual' || next.kind !== 'virtual'
    if (!get().search && scopeChanged) void reload()
  }

  /**
   * 移动导航光标（规格 §2.4 的 shift+n / shift+p）——**只动光标**。
   *
   * 这是本函数存在的全部理由：它**必须不碰** navSelection / filter / selectedId。
   * 第一版把「移动」与「打开」合成一步（移动即 selectNav），于是 shift+o 只剩「取消」，
   * 规格 §2.4 的两行行为塌缩成一行（2026-10-10 返工）。
   *
   * 边界：到头/到尾**夹住不动**（不绕回）。光标一开始就不在表里（选中的源刚被退订）时退回表首，
   * 而不是静默不动 —— 停在一个不存在的行上会让之后每一键都毫无反应。
   */
  const moveNavCursor = (delta: 1 | -1): void => {
    const rows = navRowsOf(get().feeds, get().foldedFolders, get().folders.map((folder) => folder.name), get().tags)
    if (rows.length === 0) return
    const at = rows.findIndex((row) => navCursorKey(row) === navCursorKey(get().navCursor))
    const from = at < 0 ? 0 : at
    const next = rows[Math.min(rows.length - 1, Math.max(0, from + delta))]
    if (next === undefined || navCursorKey(next) === navCursorKey(get().navCursor)) return
    set({ navCursor: next })
  }

  /**
   * 打开光标所在行（规格 §2.4 的 shift+o）——**等同点击它**，所以逐行复用鼠标那条动作：
   *   - 源行     → selectNav（含「再选同源 = 取消」的既有裁决，键盘路径原样继承）；
   *   - 虚拟视图行 → setFilter（顶栏那组按钮的同一个入口，左栏三行是它的镜像）。
   *
   * 刻意**不**自作主张「打开虚拟视图行就退出源作用域」：鼠标点左栏那个「未读」行也只走 setFilter，
   * 选着源时两处都会变成「源 × filter 叠加」（规格 §2.1 / 任务 2 的裁决）。
   * 「等同点击」这句话要成立，键盘就不能比鼠标多做一步。
   */
  const toggleFolder = (folder: string): void => {
    const foldedFolders = new Set(get().foldedFolders)
    if (foldedFolders.has(folder)) foldedFolders.delete(folder)
    else foldedFolders.add(folder)
    set({ foldedFolders, navCursor: { kind: 'folder', folder } })
  }

  const openNavCursor = (): void => {
    const cursor = get().navCursor
    if (cursor.kind === 'folder') { toggleFolder(cursor.folder); return }
    if (cursor.kind === 'tag') { selectNav({ kind: 'tag', tagId: cursor.tagId }); return }
    if (cursor.kind === 'feed') { selectNav({ kind: 'feed', feedId: cursor.feedId }); return }
    setFilter(cursor.filter)
  }

  /** 左栏显隐（任务 6 的 u 键接线用）。左栏曾经收起过是用户会期待的「重开后还是那样」，故一并记忆。 */
  const toggleNav = (): void => {
    set({ navVisible: !get().navVisible })
    persistView()
  }

  return { selectNav, moveNavCursor, openNavCursor, toggleNav, toggleFolder }
}
