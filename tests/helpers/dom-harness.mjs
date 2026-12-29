/**
 * 真实 React + 真实构建产物 + jsdom 的公共测试基座（#c6）。
 *
 * 为什么单独成模块：7 处真实 DOM 测试夹具此前各自复制了 checkout 探测、jsdom 全局装卸、
 * React 延迟 require、ResizeObserver 桩、bundle 加载、MessageChannel 让路、waitFor / settle、
 * 长定时器捕获与清理登记；其中 5 处还在 monkey-patch `window.fetch` 并手写假 HTTP 信封。
 *
 * 收口后分为两层最小原语：
 *  1. `createDomSession()`：单组件挂载底座（`source-pack-import-dom.test.mjs` 直接使用）；
 *  2. `mountReaderDom({ rpc, ... })`：整树 Reader 底座，直接走 `ReaderStoreDeps.rpc` 接缝
 *     （不再碰 `window.fetch`），默认接入 `captureLongTimers()`，并追踪在飞 RPC 与 DOM 变更。
 *
 * 各套件只保留自己的领域 `rpc` adapter，不把业务端点夹具堆成「上帝夹具」。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { checkoutRoot, closeDomAfterUnmount, shellReactPackages } from './dsh-react.mjs'
import { captureLongTimers } from './timer-capture.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const BUNDLE = join(ROOT, 'lib', 'client.js')
const require_ = createRequire(join(ROOT, 'package.json'))

const DEFAULT_GLOBALS = [
  'window', 'document', 'HTMLElement', 'Element', 'Node',
  'KeyboardEvent', 'PointerEvent', 'MouseEvent', 'ResizeObserver',
]

function loadDomStack() {
  const checkout = checkoutRoot()
  if (checkout === undefined) return undefined
  try {
    const jsdomPath = require_.resolve('jsdom', { paths: [checkout] })
    const reactPackages = shellReactPackages(checkout)
    if (reactPackages === undefined) return undefined
    return { JSDOM: require_(jsdomPath).JSDOM, ...reactPackages }
  } catch (error) {
    // 不静默：解析失败要能看出是环境能力缺失还是 dsh checkout 路径变化。
    console.warn('[dom-harness] 真实 React/jsdom 装配失败，跳过 DOM 测试：', error instanceof Error ? error.message : error)
    return undefined
  }
}

export const DOM_STACK = loadDomStack()
export const domSkip = DOM_STACK === undefined ? { skip: '环境缺真实 React/jsdom（见 tests/helpers/dom-harness.mjs）' } : {}

/** 模块级收尾登记表：各套件 afterEach 调 cleanupAllDom() 统一释放未决 handle。 */
const liveCleanups = []

/** 复用既有 store 重挂时，把新挂载的 trackedRpc 接管进来，确保 pendingRpc / requests 归属当前挂载。 */
const storeRpcSlots = new WeakMap()

export async function cleanupAllDom() {
  while (liveCleanups.length > 0) {
    try {
      await liveCleanups.pop()()
    } catch (error) {
      console.warn('[dom-harness] 收尾失败：', error)
    }
  }
}

/**
 * 等 predicate() 为真；固定 sleep 是在赌机器速度，超时带 label 明确报错。
 */
export async function waitFor(predicate, { timeout = 2000, interval = 5, label = '条件' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    if (await predicate()) return
    if (Date.now() >= deadline) throw new Error('等待超时（' + timeout + 'ms）：' + label)
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}

/**
 * 受控 input / select 写值并派发 React 认的事件（原生 setter 绕过 value tracker）。
 */
export function setControlValue(win, element, value) {
  const isSelect = element.tagName === 'SELECT'
  const proto = isSelect ? win.HTMLSelectElement.prototype : win.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  if (setter === undefined) throw new Error('找不到 ' + element.tagName + ' 的 value setter')
  setter.call(element, value)
  element.dispatchEvent(new win.Event(isSelect ? 'change' : 'input', { bubbles: true }))
}

/**
 * 第一层原语：创建 jsdom 窗口、装配真实 React 并加载构建产物 `lib/client.js`。
 */
export function createDomSession({ tag = 'dom-harness', extraGlobals = [] } = {}) {
  const { JSDOM } = DOM_STACK
  const globalKeys = [...new Set([...DEFAULT_GLOBALS, ...extraGlobals])]
  const globalSnapshot = {}
  for (const key of globalKeys) globalSnapshot[key] = globalThis[key]

  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', { pretendToBeVisual: true })
  const win = dom.window
  globalThis.window = win
  globalThis.document = win.document
  globalThis.HTMLElement = win.HTMLElement
  globalThis.Element = win.Element
  globalThis.Node = win.Node
  globalThis.KeyboardEvent = win.KeyboardEvent
  globalThis.PointerEvent = win.PointerEvent
  globalThis.MouseEvent = win.MouseEvent
  // jsdom 无布局引擎：getClientRects 恒为空会让 keyboard-routing 的可见性守卫直接 return。
  win.Element.prototype.getClientRects = function () { return [{}] }

  // 受控 ResizeObserver 桩：记录所有观察器与目标，供 scroll-dom 显式模拟「内容长高」。
  const observers = []
  class ResizeObserverStub {
    constructor(callback) { this.callback = callback; this.targets = [] }
    observe(target) { this.targets.push(target); observers.push(this) }
    unobserve() {}
    disconnect() {
      const index = observers.indexOf(this)
      if (index >= 0) observers.splice(index, 1)
    }
  }
  globalThis.ResizeObserver = ResizeObserverStub
  win.ResizeObserver = ResizeObserverStub

  // React 必须在 jsdom 全局就位后再 require（docs/pitfalls.md §2.11：canUseDOM 在加载期定值）。
  const React = require_(DOM_STACK.reactPath)
  const jsxRuntime = require_(join(DOM_STACK.reactPath, 'jsx-runtime'))
  const createRoot = require_(join(DOM_STACK.reactDomPath, 'client')).createRoot

  let captured = null
  win.__ModuleLoader__ = { load: (entry) => { captured = entry } }
  vm.runInThisContext(readFileSync(BUNDLE, 'utf8'), { filename: 'client.js' })
  assert.ok(captured !== null, 'bundle 没有调用 window.__ModuleLoader__.load')
  const exportsObj = captured.factory((specifier) => {
    if (specifier === 'react') return React
    if (specifier === 'react/jsx-runtime') return jsxRuntime
    throw new Error('未预期的外部依赖：' + specifier)
  })

  // 让出一次任务：React 调度走 MessageChannel，与 timers 队列分离。
  const nextTask = () => new Promise((resolve) => {
    if (typeof win.MessageChannel !== 'function') { setTimeout(resolve, 0); return }
    const channel = new win.MessageChannel()
    channel.port1.onmessage = () => { channel.port1.close(); channel.port2.close(); resolve() }
    channel.port2.postMessage(0)
  })

  const extraCleanups = []
  const onCleanup = (fn) => { extraCleanups.push(fn) }

  let closing
  const cleanup = () => {
    if (closing !== undefined) return closing
    while (extraCleanups.length > 0) {
      try {
        extraCleanups.pop()()
      } catch (error) {
        console.warn('[' + tag + '] unmount 失败：', error)
      }
    }
    closing = closeDomAfterUnmount(dom, globalSnapshot)
    return closing
  }
  liveCleanups.push(cleanup)

  const mountNode = (element, container = win.document.getElementById('root')) => {
    const root = createRoot(container)
    root.render(element)
    return root
  }

  return {
    dom,
    win,
    React,
    createRoot,
    exports: exportsObj,
    observers,
    nextTask,
    mountNode,
    onCleanup,
    cleanup,
    $: (selector) => win.document.querySelector(selector),
    $$: (selector) => [...win.document.querySelectorAll(selector)],
  }
}

/**
 * 第二层原语：挂载完整 `Reader`，直接经 `ReaderStoreDeps.rpc` 接缝通信（不碰 `window.fetch`）。
 */
export async function mountReaderDom({
  rpc,
  store: existingStore,
  deps = {},
  waitTimeout = 2000,
  settleTimeout = 2000,
  initialAllowPending = false,
  defaultAllowPending = false,
  pressTarget = 'document',
  afterMount,
  tag = 'dom-harness',
} = {}) {
  if (typeof rpc !== 'function') throw new Error('mountReaderDom 需要提供 rpc 函数')
  const session = createDomSession({ tag })
  const { win, React, createRoot, exports: exportsObj, nextTask } = session
  const RpcErrorClass = exportsObj.RpcError
  const fail = (error) => {
    throw new RpcErrorClass(error.code, error.message, error.details ?? {})
  }

  const requests = []
  let pendingRpc = 0
  const trackedRpc = async (endpoint, payload, signal) => {
    pendingRpc += 1
    requests.push({ endpoint, payload })
    try {
      return await rpc(endpoint, payload, {
        RpcError: RpcErrorClass,
        // 传输失败 / HTTP 状态失败的类型也要能造：重试与可读文案的用例需要真实类型（不能靠字符串）。
        TransportError: exportsObj.TransportError,
        HttpError: exportsObj.HttpError,
        fail, signal,
      })
    } finally {
      pendingRpc -= 1
    }
  }

  // 通知的 10s 自动消失窗口默认只捕获不排程（避免 judge 进程白等 10 秒）。
  const longTimers = captureLongTimers()
  const storeDeps = {
    rpc: trackedRpc,
    setTimeout: longTimers.setTimeout,
    clearTimeout: longTimers.clearTimeout,
    ...deps,
  }
  const createStore = (overrides = {}) => {
    const slot = { current: overrides.rpc ?? trackedRpc }
    const created = exportsObj.createReaderStore({
      ...storeDeps,
      ...overrides,
      rpc: (endpoint, payload, signal) => slot.current(endpoint, payload, signal),
    })
    storeRpcSlots.set(created, slot)
    return created
  }
  const store = existingStore ?? createStore()
  if (existingStore !== undefined) {
    const slot = storeRpcSlots.get(existingStore)
    if (slot !== undefined) {
      const previous = slot.current
      slot.current = trackedRpc
      session.onCleanup(() => { slot.current = previous })
    }
  }

  const container = win.document.getElementById('root')
  const Reader = exportsObj.createReader(store)
  let root = createRoot(container)
  let mounted = true
  const renderReader = () => { root.render(React.createElement(Reader)) }
  renderReader()

  session.onCleanup(() => {
    if (mounted) {
      mounted = false
      root.unmount()
    }
  })

  const boundWaitFor = (predicate, opts = {}) => waitFor(predicate, { timeout: waitTimeout, ...opts })

  /**
   * 等到界面稳定：没有在飞 RPC，且 DOM 连续 quietTicks 个刻度无变更。
   * 超时抛出带在飞数与变更数的错误，不静默放行。
   */
  const settle = async ({ timeout = settleTimeout, quietTicks = 2, allowPending = defaultAllowPending } = {}) => {
    let mutations = 0
    const observer = new win.MutationObserver(() => { mutations += 1 })
    observer.observe(win.document, { subtree: true, childList: true, attributes: true, characterData: true })
    try {
      let seen = -1
      let quiet = 0
      let ticks = 0
      const deadline = Date.now() + timeout
      while (Date.now() < deadline) {
        await nextTask()
        await new Promise((resolve) => setTimeout(resolve, 0))
        ticks += 1
        if (!allowPending && pendingRpc > 0) { quiet = 0; continue }
        if (mutations === seen) {
          quiet += 1
          if (quiet >= quietTicks && ticks >= 2) return
        } else {
          seen = mutations
          quiet = 0
        }
      }
      throw new Error('等界面稳定超时（' + timeout + 'ms）：在飞 RPC ' + pendingRpc + ' 个，DOM 变更 ' + mutations + ' 次')
    } finally {
      observer.disconnect()
    }
  }

  await waitFor(() => container.childNodes.length > 0, { timeout: 2000, label: 'Reader 首次上屏' })
  await settle({ allowPending: initialAllowPending })

  const press = (key, shiftKey = false) => {
    const target = pressTarget === 'active' ? (win.document.activeElement ?? win.document) : win.document
    const event = new win.KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })
    target.dispatchEvent(event)
    return event.defaultPrevented
  }

  const unmount = async () => {
    if (!mounted) return
    mounted = false
    root.unmount()
    await settle()
  }

  const remount = async () => {
    if (mounted) root.unmount()
    root = createRoot(container)
    mounted = true
    renderReader()
    await waitFor(() => container.childNodes.length > 0, { timeout: 2000, label: 'Reader 重新上屏' })
    await settle()
  }

  const api = {
    ...session,
    store,
    createStore,
    requests,
    calls: (endpoint) => requests.filter((entry) => entry.endpoint === endpoint),
    press,
    settle,
    waitFor: boundWaitFor,
    unmount,
    remount,
    longTimers,
  }
  if (afterMount !== undefined) await afterMount(api)
  return api
}
