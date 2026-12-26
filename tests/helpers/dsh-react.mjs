/**
 * 从 DSH checkout 装配真实 React / ReactDOM 的公共定位器（DOM 测试共用）。
 *
 * 为什么不能按 `node_modules/.pnpm` 的前缀盲扫：DSH 0.3.0 起 .pnpm 里同时留着文档站的
 * react@18.3.1 与 web shell 的 react@19.3.1，`find(prefix + '@')` 先命中 18，再和
 * react-dom@19.3.1 配成跨代组合 —— React 拒绝渲染，所有 DOM 测试只看到「Reader 首次上屏」
 * 超时（2026-12-26 升级后实测）。`apps/web/node_modules` 的链接才是浏览器模块表提供的
 * 同一对版本。
 */
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 依次探测 dsh checkout（与 scripts/build.sh 同一串候选路径）。
 * @returns {string | undefined} 拥有 node_modules/.pnpm 的 checkout 根目录
 */
export function checkoutRoot() {
  const home = process.env['HOME'] ?? ''
  const candidates = [
    process.env['DSH_CHECKOUT'],
    join(home, 'dsh-harness'),
    join(home, 'dsh'),
    join(home, '.dsh', 'dsh-harness'),
    join(home, 'deepseek-harness'),
  ]
  return candidates.find((candidate) => candidate !== undefined && existsSync(join(candidate, 'node_modules', '.pnpm')))
}

/**
 * web shell 实际使用的 React / ReactDOM 包目录。
 * @param {string} checkout - dsh checkout 根目录
 * @returns {{ reactPath: string, reactDomPath: string } | undefined} 任一链接缺失时为 undefined
 */
export function shellReactPackages(checkout) {
  const reactPath = join(checkout, 'apps', 'web', 'node_modules', 'react')
  const reactDomPath = join(checkout, 'apps', 'web', 'node_modules', 'react-dom')
  if (!existsSync(reactPath) || !existsSync(reactDomPath)) return undefined
  return { reactPath: realpathSync(reactPath), reactDomPath: realpathSync(reactDomPath) }
}

/**
 * unmount 之后收尾 jsdom：等 React 19 的调度器把提交后补排的 passive effect 跑完，
 * 再关窗并还原全局。
 *
 * React 19 的调度回调入口读 `window.event`；若 unmount 后立刻还原全局 window，回调会在
 * 测试结束后炸成 `Cannot read properties of undefined (reading 'event')`（node:test 报
 * asynchronous activity after the test ended）。还原带条件：下一例已挂上自己的 window 时
 * 不覆盖它。
 * @param dom - 本夹具创建的 JSDOM 实例
 * @param globalSnapshot - mount 前保存的全局值表（key → 原值）
 * @returns {Promise<void>} 在关窗与全局还原完成后 resolve
 */
export function closeDomAfterUnmount(dom, globalSnapshot) {
  const live = {}
  for (const key of Object.keys(globalSnapshot)) live[key] = globalThis[key]
  return new Promise((resolve) => {
    setImmediate(() => {
      dom.window.close()
      for (const key of Object.keys(globalSnapshot)) {
        if (globalThis[key] !== live[key]) continue
        try {
          globalThis[key] = globalSnapshot[key]
        } catch (error) {
          console.warn('[dsh-react] 全局还原失败：', key, error)
        }
      }
      resolve()
    })
  })
}
