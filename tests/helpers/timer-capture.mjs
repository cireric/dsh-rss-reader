/**
 * 长定时器捕获器：把「N 秒后才到点」的定时器从**真排程**换成**可断言的事实**。
 *
 * 为什么需要（`实测`，2026-11-30 二次提速轮）：通知的自动消失窗口是
 * `NOTICE_DURATION_DEFAULT_MS = 10_000`（src/preferences.ts:137）。它由 store 的
 * `deps.setTimeout` 排程，而测试结束时没人清理 ⇒ node:test 要等事件循环排空，
 * **每个碰到通知的 judge 进程白等 10.04 秒**。7 个 judge 文件因此多付 10s/次；
 * 94/465 条变异命中这条路径，串行合计 978s（占全量门槛 66%）。
 *
 * 判据不降反升：窗口**时长**由断言钉住（见 notices.test.mjs 的 deadline 断言与
 * 各夹具的「通知窗口被武装」用例），等待本身不再进墙钟。
 *
 * 只捕获 `ms >= atLeastMs` 的：更短的定时器（300ms 去抖 / 1400ms 保存反馈 / 180ms 慢加载）
 * 有关键行为语义，必须照常真跑。
 */
import { NOTICE_DURATION_DEFAULT_MS } from '../../lib/preferences.js'

/**
 * 造一对 setTimeout/clearTimeout 替身：命中的定时器只登记不排程。
 *
 * 返回的 `captured` 是登记表（`{ id, fn, ms }`），用例据此断言「窗口确实被武装」。
 * 未命中的句柄原样交回真 `clearTimeout`，避免把别的定时器一起吞掉。
 */
export function captureLongTimers({ atLeastMs = NOTICE_DURATION_DEFAULT_MS } = {}) {
  const captured = []
  let seq = 0
  const setTimeout = (fn, ms, ...args) => {
    if (typeof ms === "number" && ms >= atLeastMs) {
      seq -= 1
      captured.push({ id: seq, fn, ms })
      return seq
    }
    return globalThis.setTimeout(fn, ms, ...args)
  }
  const clearTimeout = (handle) => {
    const index = captured.findIndex((entry) => entry.id === handle)
    if (index >= 0) { captured.splice(index, 1); return }
    globalThis.clearTimeout(handle)
  }
  return { captured, setTimeout, clearTimeout }
}
