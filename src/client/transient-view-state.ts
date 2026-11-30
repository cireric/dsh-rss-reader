/**
 * 瞬时视图状态：一次阅读会话里只影响当前渲染、不落盘的状态。
 *
 * 为什么收成一个 module（候选 7，2026-12-01）：
 *  - 这些状态此前各占一个 useState，再各抄一遍进 `KeyRoutingCtx`、keydown 依赖数组、
 *    `ArticleView` props —— 加一个状态要改四处，漏一处就是静默失效。`expanded` / `helpOpen` /
 *    `imagesExpanded` / `lightboxSrc` 的注释里都记着同一句「一个都不能少」。
 *  - 现在只有一个对象：`state` 给视图读，`commands` 给视图写。`KeyRoutingCtx` 与 `ArticleView`
 *    各只多一个 `transient` 字段；加状态只改 `TransientViewState`，依赖数组不再增长。
 *  - 命令全部用函数式更新，`commands` 的身份跨渲染稳定，不捕获旧 state —— 「闭包读到注册那一刻
 *    的值」那一族事故不再靠依赖数组逐个字段去堵。
 *
 * 不落盘：这些是本次阅读的瞬时态（spec 决策 9）；持久化偏好归 store / config.json。
 */
import { useMemo, useState } from 'react'
import { EMPTY_IMAGE_GROUPS } from '../image-fold.js'
import { nextExpandedOf } from './nav-model.js'

export interface TransientViewState {
  readonly expanded: string | undefined
  readonly helpOpen: boolean
  readonly imagesExpanded: boolean | undefined
  readonly expandedGroups: ReadonlySet<number>
  readonly lightboxSrc: string | undefined
  readonly markAllConfirm: boolean
}

export interface TransientViewCommands {
  setExpanded(next: string | undefined): void
  /** 行点击 / Enter / Space 的展开切换：与 `o` 共用 `nextExpandedOf` 这一条判据。 */
  toggleExpanded(itemId: string): void
  setHelpOpen(next: boolean): void
  setImagesExpanded(next: boolean | undefined): void
  /** 点折叠提示：只展开这一组，保留其它组（函数式累加，连点两组不会互相覆盖）。 */
  expandImageGroup(index: number): void
  /** `i` 的「整篇统一」：把组级覆盖清回空集。 */
  resetImageGroups(): void
  openLightbox(src: string): void
  closeLightbox(): void
  setMarkAllConfirm(next: boolean): void
  /** 换篇 / 离开正文：清掉两个图片覆盖与灯箱（阅读进度不走这里）。 */
  resetForArticle(): void
}

export interface TransientView {
  readonly state: TransientViewState
  readonly commands: TransientViewCommands
}

const INITIAL_STATE: TransientViewState = {
  expanded: undefined,
  helpOpen: false,
  imagesExpanded: undefined,
  expandedGroups: EMPTY_IMAGE_GROUPS,
  lightboxSrc: undefined,
  markAllConfirm: false,
}

export function useTransientView(): TransientView {
  const [state, setState] = useState<TransientViewState>(INITIAL_STATE)

  // commands 只依赖稳定的 setState：所有写入都走函数式更新，永远基于最新 state。
  const commands = useMemo<TransientViewCommands>(() => ({
    setExpanded: (next) => setState((current) => current.expanded === next ? current : { ...current, expanded: next }),
    toggleExpanded: (itemId) => setState((current) => {
      const next = nextExpandedOf(current.expanded, itemId)
      return next === current.expanded ? current : { ...current, expanded: next }
    }),
    setHelpOpen: (next) => setState((current) => current.helpOpen === next ? current : { ...current, helpOpen: next }),
    setImagesExpanded: (next) => setState((current) => current.imagesExpanded === next ? current : { ...current, imagesExpanded: next }),
    expandImageGroup: (index) => setState((current) => {
      if (current.expandedGroups.has(index)) return current
      const next = new Set(current.expandedGroups)
      next.add(index)
      return { ...current, expandedGroups: next }
    }),
    resetImageGroups: () => setState((current) => current.expandedGroups === EMPTY_IMAGE_GROUPS
      ? current
      : { ...current, expandedGroups: EMPTY_IMAGE_GROUPS }),
    openLightbox: (src) => setState((current) => current.lightboxSrc === src ? current : { ...current, lightboxSrc: src }),
    closeLightbox: () => setState((current) => current.lightboxSrc === undefined ? current : { ...current, lightboxSrc: undefined }),
    setMarkAllConfirm: (next) => setState((current) => current.markAllConfirm === next ? current : { ...current, markAllConfirm: next }),
    resetForArticle: () => setState((current) => {
      // 与原先三个 setter 各自 bail 的行为一致：首屏 / 已复位时返回原对象，不制造一次多余渲染。
      if (current.imagesExpanded === undefined
        && current.expandedGroups === EMPTY_IMAGE_GROUPS
        && current.lightboxSrc === undefined) return current
      return { ...current, imagesExpanded: undefined, expandedGroups: EMPTY_IMAGE_GROUPS, lightboxSrc: undefined }
    }),
  }), [])

  return useMemo(() => ({ state, commands }), [state, commands])
}
