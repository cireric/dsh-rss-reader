/**
 * 「今天到此为止」分界线的位置判据（FR-01）——**唯一实现**。
 *
 * 分界线是「全部时间」档位列表里的一条视觉分隔：它上面的行属于今天，下面的更早。
 * 这里只回答一个问题：这条线该插在第几行之前（或不该画）。渲染、文案、档位判断在
 * `index.tsx`；日界算术在 `src/display-window.ts`（ADR-0005 的唯一裁决者），本模块不自己算 00:00。
 *
 * **为什么按 `recency` 而不是 `publishedAt` 判**：列表的排序键是
 * `recency = COALESCE(published_at, fetched_at)`（`src/cursor.ts` 的 `recencyOf`）。没有发布日期的
 * 条目按抓取时间参与排序 —— 刚抓到的那条会排在列表最前。若这里改按 `publishedAt` 判，它会被
 * 算成「不是今天」，于是分界线落在第一位之前（或因为 `index === 0` 干脆不画），看起来像
 * 「今天一条都没有」。用排序键则 `index` 恒等于「顶部连续属于今天的那一段」的长度，与眼睛一致。
 *
 * 语义差异是有意的：显示窗与未读三联把无日期条目算进「无日期」，分界线把当天抓到的算进
 * 「今天」。两者回答的不是同一个问题（前者「属于哪一天」，后者「列表从哪里开始不是今天进来的」）。
 */
import { recencyOf } from './cursor.js'

/**
 * 分界线应插在第几行之前；`undefined` = 不画。
 *
 * 不画的两种情形都必须区分出来，否则会画出一条误导的线：
 *  · `index === 0`：今天没有条目 —— 画在首位等于说「下面全是更早的」，但顶部本该是今天；
 *  · `index === items.length`：已加载的全是今天 —— 下面没有更早的，这条线没有分隔对象。
 *
 * 空列表自然落到 `index === 0`，不单独分支。
 */
export function todayDividerIndexOf(
  items: readonly { readonly publishedAt?: string; readonly fetchedAt: string }[],
  todayFrom: string,
): number | undefined {
  let index = 0
  while (index < items.length) {
    // 不写 `items[index] === undefined` 的兜底：循环条件已经保证它存在，而
    // `noUncheckedIndexedAccess` 没开 ⇒ 那个分支永远走不到（docs/pitfalls.md §1.13）。
    const item = items[index]
    if (recencyOf(item) < todayFrom) break
    index += 1
  }
  return index === 0 || index === items.length ? undefined : index
}
