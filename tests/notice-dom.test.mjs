/**
 * FR-03 01：通知浮层的 DOM 层验收（N1 / N4–N6 / N13–N16）；FR-03 04 追加 N9。
 *
 * 为什么必须用真实 React + jsdom：本票一半的承诺是接线 —— pointerenter / focusin 暂停、
 * × 只关一条、消失时焦点归还面板根、设置页改完立即生效。假 React 夹具忽略依赖数组、
 * 也没有真正的事件冒泡与 activeElement，这些一条都表达不了。
 *
 * 装配沿 tests/settings-page-dom.test.mjs 的 loadStack/mount 样板：jsdom 与 react/react-dom
 * 从 dsh checkout 解析，缺依赖则整组跳过；只桩本票会碰到的端点。
 * 时钟走 store 的依赖接缝（deps.now / setTimeout / clearTimeout）：通知时长可以用毫秒级
 * 推进来断言，不让每个 judge 真等 1 秒。退出动画用真实 150ms（组件内部 window.setTimeout），
 * 测试只等它结束，不等通知时长。
 */
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLE = join(ROOT, 'lib', 'client.js')
const require_ = createRequire(join(ROOT, 'package.json'))

function checkoutRoot() {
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

function pnpmPackage(checkout, prefix) {
  const store = join(checkout, 'node_modules', '.pnpm')
  const dir = readdirSync(store).find((entry) => entry.startsWith(prefix + '@'))
  return dir === undefined ? undefined : join(store, dir, 'node_modules', prefix)
}

function loadStack() {
  const checkout = checkoutRoot()
  if (checkout === undefined) return undefined
  try {
    const jsdomPath = require_.resolve('jsdom', { paths: [checkout] })
    const reactPath = pnpmPackage(checkout, 'react')
    const reactDomPath = pnpmPackage(checkout, 'react-dom')
    if (reactPath === undefined || reactDomPath === undefined) return undefined
    return { JSDOM: require_(jsdomPath).JSDOM, reactPath, reactDomPath }
  } catch (error) {
    console.warn('[notice-dom] 真实 React/jsdom 装配失败，跳过本组测试：', error instanceof Error ? error.message : error)
    return undefined
  }
}

const STACK = loadStack()
const skip = STACK === undefined ? { skip: '环境缺真实 React/jsdom（见本文件顶部说明）' } : {}

const TUNABLE_DEFAULTS = {
  refreshFeedsPerRound: 20,
  refreshConcurrency: 5,
  minRefreshIntervalMs: 600000,
  cleanupAfterDays: 30,
  rsshubBase: '',
  translateProvider: '',
  translateModel: '',
  translateEffort: '',
  translateNoticeAck: false,
}

const liveCleanups = []
const NOTICE_EXIT_MS = 150

/** N10 的固定夹具：源包清单一条、探索目录一条无参数路由。 */
const SOURCE_PACK_ENTRY = {
  url: 'https://a.example/feed', title: '源 A', addedAt: '2026-10-10T00:00:00.000Z',
}
const EXPLORE_ROUTE = {
  namespace: 'github', siteName: 'GitHub', path: '/', name: '首页',
  categories: [], parameters: {},
  features: { requireConfig: 'none', requirePuppeteer: false, antiCrawler: false, supportPodcast: false, nsfw: false },
}

async function waitFor(predicate, { timeout = 2000, interval = 5, label = '条件' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    if (await predicate()) return
    if (Date.now() >= deadline) throw new Error('等待超时（' + timeout + 'ms）：' + label)
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}

/** 捕获式假时钟：与 notices.test.mjs 同形；只由 store 的依赖接缝使用。 */
function fakeClock() {
  let now = 0
  let seq = 0
  const jobs = new Map()
  return {
    now: () => now,
    setTimeout(handler, ms) {
      seq += 1
      jobs.set(seq, { id: seq, handler, ms, due: now + ms })
      return seq
    },
    clearTimeout(handle) { jobs.delete(handle) },
    advance(ms) {
      const target = now + ms
      for (;;) {
        const due = [...jobs.values()].filter((job) => job.due <= target).sort((a, b) => a.due - b.due)
        if (due.length === 0) break
        const job = due[0]
        jobs.delete(job.id)
        now = job.due
        job.handler()
      }
      now = target
    },
    pending() { return [...jobs.values()].map((job) => ({ ms: job.ms, due: job.due })) },
    size() { return jobs.size },
  }
}

/**
 * 起一个 DOM 环境 + 渲染真实 Reader。只保留本票需要的桩：
 * overview / settings / 视图记忆 / 标读（R16-05 起 j 移动并展开、标读；A 的确认框不写库）。
 */
async function mount({ items = [], prefs = { value: undefined, writes: [] }, settings, saveSettingsError } = {}) {
  const { JSDOM } = STACK
  const globalSnapshot = {}
  for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'KeyboardEvent', 'PointerEvent', 'MouseEvent', 'ResizeObserver', 'fetch']) {
    globalSnapshot[key] = globalThis[key]
  }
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
  // jsdom 无布局引擎：getClientRects 恒为空 ⇒ keyboard-routing 的「面板可见」守卫会直接 return。
  win.Element.prototype.getClientRects = function () { return [{}] }
  class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
  globalThis.ResizeObserver = ResizeObserverStub
  win.ResizeObserver = ResizeObserverStub

  const React = require_(STACK.reactPath)
  const jsxRuntime = require_(join(STACK.reactPath, 'jsx-runtime'))
  const createRoot = require_(join(STACK.reactDomPath, 'client')).createRoot

  const storedItems = [...items]
  // N7：overview 首屏失败要在真实 React 树上验证「常驻红条 + 无通知」，所以桩要能临时失败。
  // 只影响 overview / refresh，动作与其它端点照旧。
  let overviewFailure
  const overviewNow = () => ({
    feeds: [{ id: 'f1', title: '源一' }],
    items: storedItems, folders: [], tags: [], unread: 0,
    perFeedUnread: { f1: 0 }, refreshed: false,
  })
  const settingsState = settings ?? { effective: { ...TUNABLE_DEFAULTS }, defaults: { ...TUNABLE_DEFAULTS } }
  const rsshubState = { instances: [], hiddenNamespaces: [], hideNsfw: true }
  const ok = (value) => ({ ok: true, status: 200, json: async () => ({ ok: true, value }) })
  const failEnvelope = (error) => ({ ok: true, status: 200, json: async () => ({ ok: false, error }) })
  const requests = []
  let pendingFetches = 0
  const fetchStub = async (_url, init) => {
    const body = JSON.parse(init.body)
    requests.push({ endpoint: body.endpoint, payload: body.payload })
    if (body.endpoint === 'settings') return ok({ settings: settingsState })
    if (body.endpoint === 'saveSettings') {
      if (saveSettingsError !== undefined) return failEnvelope(saveSettingsError)
      return ok({ settings: settingsState })
    }
    if (body.endpoint === 'rsshubSettings') return ok({ rsshub: rsshubState })
    // N12 用一条真实动作产生的通知进入订阅管理页：renameFolder 成功回包只带目录，随后由动作自己 reload。
    if (body.endpoint === 'renameFolder') return ok({ folders: [] })
    if (body.endpoint === 'translateInfo') return ok({ available: false, reason: 'no-model' })
    if (body.endpoint === 'viewPreferences') return ok({ preferences: prefs.value })
    if (body.endpoint === 'saveViewPreferences') {
      prefs.value = body.payload?.preferences
      prefs.writes.push(body.payload?.preferences)
      return ok({ preferences: prefs.value })
    }
    // N10：精选源视图（源包清单 + 保存）与探索回执（receipt 必须留在按钮旁）。
    if (body.endpoint === 'sourcePack') {
      return ok({ sourcePack: { entries: [SOURCE_PACK_ENTRY], seed: { collectedAt: '2026-10-10', count: 79 } } })
    }
    if (body.endpoint === 'saveSourcePack') {
      return ok({
        sourcePack: { entries: body.payload?.entries ?? [], seed: { collectedAt: '2026-10-10', count: 79 } },
        dropped: 0,
        restored: 0,
      })
    }
    if (body.endpoint === 'exploreCatalog') {
      return ok({
        items: [EXPLORE_ROUTE], categories: [], siteTotal: 1, routeTotal: 1, matched: 1,
      })
    }
    if (body.endpoint === 'exploreBuildUrl') return ok({ url: 'https://rsshub.example/feed' })
    if (body.endpoint === 'addFeed') {
      return ok({ added: 1, existed: 0, failed: [], skipped: [], accepted: [{ url: body.payload?.url }] })
    }
    if (body.endpoint === 'markRead' || body.endpoint === 'unmarkRead') {
      const ids = Array.isArray(body.payload?.itemIds) ? body.payload.itemIds : []
      for (const id of ids) {
        const entry = storedItems.find((candidate) => candidate.id === id)
        if (entry !== undefined) entry.readAt = body.endpoint === 'markRead' ? '2026-11-22T00:00:00.000Z' : undefined
      }
      return ok({ ...overviewNow(), changed: ids.length })
    }
    if (body.endpoint === 'overview' || body.endpoint === 'refresh') {
      if (overviewFailure !== undefined) return failEnvelope({ code: 'internal', message: overviewFailure })
      return ok(overviewNow())
    }
    if (body.endpoint === 'duplicateHints') return ok({ hints: [] })
    return failEnvelope({ code: 'unknown-endpoint', message: '桩未实现 ' + body.endpoint, details: {} })
  }
  const trackedFetch = async (...args) => {
    pendingFetches += 1
    try { return await fetchStub(...args) } finally { pendingFetches -= 1 }
  }
  globalThis.fetch = trackedFetch
  win.fetch = trackedFetch

  const clock = fakeClock()
  const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0))
  const settle = async ({ timeout = 2000 } = {}) => {
    const deadline = Date.now() + timeout
    let quiet = 0
    while (Date.now() < deadline) {
      await nextTask()
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (pendingFetches > 0) { quiet = 0; continue }
      quiet += 1
      if (quiet >= 2) return
    }
    throw new Error('等界面稳定超时（' + timeout + 'ms）：在飞请求 ' + pendingFetches + ' 个')
  }

  let captured = null
  win.__ModuleLoader__ = { load: (entry) => { captured = entry } }
  vm.runInThisContext(readFileSync(BUNDLE, 'utf8'), { filename: 'client.js' })
  assert.ok(captured !== null, 'bundle 没有调用 window.__ModuleLoader__.load')
  const requireFn = (specifier) => {
    if (specifier === 'react') return React
    if (specifier === 'react/jsx-runtime') return jsxRuntime
    throw new Error('未预期的外部依赖：' + specifier)
  }
  const exportsObj = captured.factory(requireFn)
  const store = exportsObj.createReaderStore({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  const reactRoot = createRoot(win.document.getElementById('root'))
  reactRoot.render(React.createElement(exportsObj.createReader(store)))
  await waitFor(() => win.document.getElementById('root').childNodes.length > 0, { label: 'Reader 首次上屏' })
  await settle()

  const press = (key, shiftKey = false) => {
    const event = new win.KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })
    win.document.dispatchEvent(event)
    return event.defaultPrevented
  }
  const cleanup = () => {
    try { reactRoot.unmount() } catch (error) { console.warn('[notice-dom] 卸载失败：', error) }
    dom.window.close()
    for (const key of Object.keys(globalSnapshot)) {
      try { globalThis[key] = globalSnapshot[key] } catch (error) { console.warn('[notice-dom] 全局还原失败：', key, error) }
    }
  }
  liveCleanups.push(cleanup)
  const $ = (selector) => win.document.querySelector(selector)
  const $$ = (selector) => [...win.document.querySelectorAll(selector)]
  return {
    win, store, clock, requests, press, settle, waitFor, cleanup, $, $$, prefs,
    setOverviewFailure: (message) => { overviewFailure = message },
  }
}

/** 把受控 input 的值设进去并派发 React 认的 input 事件（原生 setter 绕过 React 的 value tracker）。 */
function setControlValue(win, element, value) {
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')?.set
  if (setter === undefined) throw new Error('找不到 INPUT 的 value setter')
  setter.call(element, value)
  element.dispatchEvent(new win.Event('input', { bubbles: true }))
}

/** 进入设置页并等它上屏。 */
async function openSettings(h) {
  h.$('[data-rss-settings-open]').click()
  await h.waitFor(() => h.$('[data-rss-settings-page]') !== null, { label: '设置页上屏' })
  await h.settle()
}

/** 只查询「活着」的通知：离场动画的副本还挂在 DOM 上 150ms，但不再是队列成员。 */
function liveNotices(h) {
  return h.$$('[data-rss-notice]:not([data-rss-notice-leaving])')
}

async function notifyMany(h, entries) {
  // 面板挂载自己会走一次 load('refresh')，FR-03 02 起它也会入队一条「本轮…」信息通知（旧实现同样写
  // state.notice）。每条用例只想断言自己发的那几条，先清掉挂载产物，避免断言被无关通知挤偏。
  h.store.clearNotices()
  for (const [level, message] of entries) h.store.notify(level, message)
  await h.settle()
}

afterEach(() => {
  while (liveCleanups.length > 0) {
    try { liveCleanups.pop()() } catch (error) { console.warn('[notice-dom] 收尾失败：', error) }
  }
})

test('N1 三档通知：data-rss-notice-level 正确，每条除关闭按钮外没有 button', skip, async () => {
  const h = await mount({ items: [{ id: 'a1', feedId: 'f1', title: 'A' }] })
  try {
    await notifyMany(h, [['success', '成功文案'], ['info', '信息文案'], ['error', '失败文案']])
    const nodes = liveNotices(h)
    assert.equal(nodes.length, 3, '三档各渲染一条')
    assert.deepEqual(nodes.map((node) => node.getAttribute('data-rss-notice-level')), ['success', 'info', 'error'])
    assert.deepEqual(nodes.map((node) => node.querySelector('[data-rss-notice-message]').textContent),
      ['成功文案', '信息文案', '失败文案'], '文案走 data-rss-notice-message')
    for (const node of nodes) {
      const buttons = [...node.querySelectorAll('button')]
      assert.equal(buttons.length, 1, 'N1：通知内除关闭按钮外不许有 button')
      assert.ok(buttons[0].hasAttribute('data-rss-notice-close'), '唯一按钮必须是关闭按钮')
    }
  } finally {
    h.cleanup()
  }
})

test('N4 DOM 通知到点自动消失（短时长）', skip, async () => {
  const h = await mount({ items: [{ id: 'a1', feedId: 'f1', title: 'A' }] })
  try {
    h.store.setNoticeDurationMs(1_000)
    await h.settle()
    await notifyMany(h, [['success', '会消失']])
    assert.equal(liveNotices(h).length, 1)
    assert.deepEqual(h.clock.pending().map((job) => job.ms), [1000], '前置：1 秒通知定时器已武装')

    h.clock.advance(1000)
    await h.settle()
    assert.equal(h.store.get().notices.length, 0, 'store 队列到点清空')
    await h.waitFor(() => liveNotices(h).length === 0, { label: '通知节点从 DOM 消失（含 150ms 离场）' })
  } finally {
    h.cleanup()
  }
})

test('N5 DOM 悬停暂停计时，离开后按剩余时间消失', skip, async () => {
  const h = await mount({ items: [{ id: 'a1', feedId: 'f1', title: 'A' }] })
  try {
    h.store.setNoticeDurationMs(1_000)
    await h.settle()
    await notifyMany(h, [['success', '悬停我']])
    const notice = liveNotices(h)[0]
    assert.ok(notice !== undefined)

    // jsdom 有 PointerEvent；React 的 onPointerEnter 由 pointerover/pointerout 派生。
    notice.dispatchEvent(new h.win.PointerEvent('pointerover', { bubbles: true, relatedTarget: null }))
    await h.settle()
    assert.equal(h.clock.pending().length, 0, '悬停必须清掉该条的定时器')

    h.clock.advance(5_000)
    await h.settle()
    assert.equal(h.store.get().notices.length, 1, '悬停超过原时长后仍在')
    assert.equal(liveNotices(h).length, 1)

    notice.dispatchEvent(new h.win.PointerEvent('pointerout', { bubbles: true, relatedTarget: null }))
    await h.settle()
    assert.deepEqual(h.clock.pending().map((job) => job.ms), [1000], '离开后按剩余 1000ms 重排')
    h.clock.advance(1000)
    await h.settle()
    assert.equal(h.store.get().notices.length, 0, '剩余时间到点后消失')

    // focusin / focusout 同一语义：键盘用户聚焦关闭按钮时暂停
    await notifyMany(h, [['info', '聚焦我']])
    const close = h.$('[data-rss-notice-close]')
    close.focus()
    await h.settle()
    assert.equal(h.win.document.activeElement, close)
    assert.equal(h.clock.pending().length, 0, 'focusin 也必须暂停计时')
    h.clock.advance(5_000)
    await h.settle()
    assert.equal(h.store.get().notices.length, 1, '聚焦超过原时长后仍在')
    h.$('[data-dsh-rss-reader]').focus()
    await h.settle()
    assert.equal(h.clock.pending().length, 1, 'focusout 后恢复计时')
  } finally {
    h.cleanup()
  }
})

test('N6 DOM 关闭按钮只移除该条，失败通知同样可关闭', skip, async () => {
  const h = await mount({ items: [{ id: 'a1', feedId: 'f1', title: 'A' }] })
  try {
    await notifyMany(h, [['success', '成功一'], ['error', '失败二']])
    const [first] = h.store.get().notices
    h.$('[data-rss-notice-close="' + first.id + '"]').click()
    await h.settle()
    assert.deepEqual(h.store.get().notices.map((notice) => notice.message), ['失败二'], '只移除被点的那条')
    assert.deepEqual(liveNotices(h).map((node) => node.querySelector('[data-rss-notice-message]').textContent), ['失败二'])

    const errorClose = h.$('[data-rss-notice-close="' + h.store.get().notices[0].id + '"]')
    assert.equal(errorClose.getAttribute('aria-label'), '关闭通知', 'N15：关闭按钮必须有无障碍名')
    errorClose.click()
    await h.settle()
    assert.equal(h.store.get().notices.length, 0, '失败通知也可以手动关闭')
    await h.waitFor(() => liveNotices(h).length === 0, { label: '两条通知都从 DOM 离场' })
  } finally {
    h.cleanup()
  }
})

test('N6b 关闭顶部一条：离场残影留在原槽位，后面的通知在动画期间不跳位', skip, async () => {
  const h = await mount({ items: [{ id: 'a1', feedId: 'f1', title: 'A' }] })
  try {
    h.store.clearNotices()
    await h.waitFor(() => h.$$('[data-rss-notice]').length === 0, { label: '挂载通知离场' })
    h.store.notify('success', '第一条')
    h.store.notify('info', '第二条')
    await h.settle()
    const [first, second] = h.store.get().notices
    assert.ok(first !== undefined && second !== undefined, '前置：两条通知都已入队')

    h.$('[data-rss-notice-close="' + first.id + '"]').click()
    // 不等 settle：慢机器上 150ms 的退场动画可能已经结束，这里只等残影上屏。
    await h.waitFor(() => h.$('[data-rss-notice-leaving]') !== null, { label: '首条进入退场动画' })
    const children = [...h.$('[data-rss-notices]').children]
    // jsdom 没有布局引擎（getClientRects 是桩），量不了 y 坐标；DOM 顺序就是「槽位不变」的等价判据：
    // 残影仍排首位，第二条就不会在动画期间上移。
    assert.equal(children.length, 2, '一条活着的 + 一条残影')
    assert.equal(children[0].getAttribute('data-rss-notice'), String(first.id), '残影必须留在原槽位（首位）')
    assert.ok(children[0].hasAttribute('data-rss-notice-leaving'), '首位是离场副本')
    assert.equal(children[0].getAttribute('aria-hidden'), 'true', '残影对读屏隐藏')
    assert.equal(children[0].querySelector('button'), null, '残影不可交互')
    assert.equal(children[1].getAttribute('data-rss-notice'), String(second.id), '第二条仍在残影之后，不跳位')

    await h.waitFor(() => h.$$('[data-rss-notice]').length === 1, { label: '残影 150ms 后离场' })
    assert.equal(liveNotices(h)[0]?.getAttribute('data-rss-notice'), String(second.id), '离场后第二条仍在')
  } finally {
    h.cleanup()
  }
})

test('N13 设置页通知停留时长：1–60 秒、默认 10、改动生效并落盘、越界红字不落盘', skip, async () => {
  const prefs = { value: undefined, writes: [] }
  const h = await mount({ prefs })
  try {
    await openSettings(h)
    const row = h.$('[data-rss-setting="noticeDurationMs"]')
    assert.ok(row !== null, '「显示」区必须有通知停留时长行')
    assert.equal(row.querySelector('.dsh-rss-settings-label').textContent, '通知停留时长')
    assert.match(row.textContent, /悬停或聚焦时暂停计时/, '帮助文案是验收项')
    const input = row.querySelector('[data-rss-notice-duration]')
    assert.ok(input !== null, '必须有小号视图偏好数值输入（不复用 settings.json 的 NumberSettingRow）')
    assert.equal(input.value, '10', '默认 10 秒')
    assert.equal(h.store.get().noticeDurationMs, 10_000)

    input.focus()
    setControlValue(h.win, input, '5')
    input.blur()
    await h.settle()
    assert.equal(h.store.get().noticeDurationMs, 5_000, '改后立即生效')
    assert.equal(prefs.value.noticeDurationMs, 5_000, '必须落进视图偏好')
    assert.equal(prefs.writes.at(-1).noticeDurationMs, 5_000, '整份写必须带 noticeDurationMs')
    assert.equal(h.requests.filter((entry) => entry.endpoint === 'saveSettings').length, 0,
      '通知时长走视图偏好，不许写 settings.json')

    const writesBefore = prefs.writes.length
    for (const bad of ['0', '61', '1.5', 'abc', '']) {
      input.focus()
      setControlValue(h.win, input, bad)
      input.blur()
      await h.waitFor(() => h.$('[data-rss-notice-duration-error]') !== null, { label: bad + ' 的就地红字' })
      assert.equal(input.value, bad, '越界输入必须保留，方便改：' + JSON.stringify(bad))
      assert.equal(prefs.writes.length, writesBefore, '越界不落盘：' + JSON.stringify(bad))
      assert.equal(h.store.get().noticeDurationMs, 5_000, '越界不许改生效值：' + JSON.stringify(bad))
    }
  } finally {
    h.cleanup()
  }
})

test('N14 通知容器：主栏内绝对定位、顶部居中、pointer-events:none、z-index 5 且帮助/确认框在上层', skip, async () => {
  const h = await mount({ items: [{ id: 'a1', feedId: 'f1', title: 'A' }] })
  try {
    await notifyMany(h, [['success', '定位']])
    const container = h.$('[data-rss-notices]')
    const notice = liveNotices(h)[0]
    const main = container.parentElement
    assert.ok(main.hasAttribute('data-rss-main-column'), '浮层必须挂在左栏右侧的主栏容器里')
    assert.notEqual(main, h.$('[data-dsh-rss-reader]'), '定位基准是内容区，不是整个面板')
    assert.equal(main.style.position, 'relative', '主栏容器必须 position:relative')
    assert.equal(container.style.position, 'absolute', '容器绝对定位，不推动布局')
    assert.equal(container.style.pointerEvents, 'none', '容器不挡下方按钮')
    assert.equal(notice.style.pointerEvents, 'auto', '每条通知自身可交互')
    assert.equal(container.style.zIndex, '5', 'z-index 5')
    assert.equal(container.style.left, '50%', '顶部居中：left 50%')
    assert.match(container.style.transform, /translateX\(-50%\)/, '顶部居中：translateX(-50%)')
    // 帮助浮窗（6）/ 确认框（7）在样式表里都必须压过通知（5）。
    // max-width 必须留在样式表里：写在 inline style 会压过 @container，窄面板保护就永远不生效。
    const styleText = h.win.document.querySelector('style').textContent
    assert.match(styleText, /\.dsh-rss-notices\s*\{[^}]*max-width:min\(560px, calc\(100% - 32px\)\)/,
      '宽面板上限 560px，且窄面板保留 32px 边距')
    assert.match(styleText, /\.dsh-rss-help\s*\{[^}]*z-index:6/, '帮助浮窗必须仍在通知之上')
    assert.match(styleText, /\.dsh-rss-confirm\s*\{[^}]*z-index:7/, '确认框必须仍在通知之上')
    assert.match(styleText, /@container[^{]*\{[^}]*\.dsh-rss-notices\s*\{[^}]*calc\(100% - 140px\)/,
      '窄面板必须收窄到 calc(100% - 140px)，避免盖住失败横幅右侧按钮')
  } finally {
    h.cleanup()
  }
})

test('N15 无障碍：error=alert、success/info=status、关闭按钮有名、reduced-motion 无动画', skip, async () => {
  const h = await mount({ items: [{ id: 'a1', feedId: 'f1', title: 'A' }] })
  try {
    await notifyMany(h, [['success', '成功'], ['info', '信息'], ['error', '失败']])
    const nodes = liveNotices(h)
    const roleOf = (level) => nodes.find((node) => node.getAttribute('data-rss-notice-level') === level).getAttribute('role')
    assert.equal(roleOf('error'), 'alert', 'error 用 assertive 的 role=alert')
    assert.equal(roleOf('success'), 'status', 'success 用 polite 的 role=status')
    assert.equal(roleOf('info'), 'status', 'info 用 polite 的 role=status')
    for (const node of nodes) {
      assert.equal(node.querySelector('button').getAttribute('aria-label'), '关闭通知')
    }
    const styleText = h.win.document.querySelector('style').textContent
    assert.match(styleText, /\.dsh-rss-notice\s*\{[^}]*animation:dsh-rss-notice-in 150ms/, '进入动画 150ms')
    assert.match(styleText, /\.dsh-rss-notice--leaving\s*\{[^}]*animation:dsh-rss-notice-out 150ms/, '退出动画 150ms')
    assert.match(styleText, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.dsh-rss-notice\s*\{\s*animation:none;?/,
      'reduced-motion 下通知无动画')
  } finally {
    h.cleanup()
  }
})

test('N16 通知消失时焦点归还面板根，随后 j / A 仍生效', skip, async () => {
  const h = await mount({
    items: [{ id: 'a1', feedId: 'f1', title: 'A' }, { id: 'a2', feedId: 'f1', title: 'B' }],
  })
  try {
    await notifyMany(h, [['error', '我要被关掉']])
    const root = h.$('[data-dsh-rss-reader]')
    const close = h.$('[data-rss-notice-close]')
    close.focus()
    assert.equal(h.win.document.activeElement, close, '前置：焦点在通知的关闭按钮上')
    close.click()
    await h.settle()
    assert.equal(h.win.document.activeElement, root, 'N16：移除时焦点必须归还面板根，不许掉到 body')

    const before = h.store.get().selectedId
    h.press('j')
    await h.settle()
    assert.notEqual(h.store.get().selectedId, before, '之后按 j 仍能移动选中')
    h.press('A')
    await h.settle()
    assert.ok(h.$('[data-rss-markall-confirm]') !== null, '之后按 A 仍能打开标读确认框')
  } finally {
    h.cleanup()
  }
})

test('N9 DOM 设置页保存失败：只有行内红字，不出现任何通知', skip, async () => {
  const h = await mount({
    items: [{ id: 'a1', feedId: 'f1', title: 'A' }],
    saveSettingsError: { code: 'write-failed', message: '磁盘满了', details: {} },
  })
  try {
    // 挂载自己会走一次 load('refresh')，FR-03 02 起会入队一条信息通知；清掉并等离场副本摘掉，
    // 这样「[data-rss-notice] 计数 0」说的是保存这次动作。
    h.store.clearNotices()
    await h.waitFor(() => h.$$('[data-rss-notice]').length === 0, { label: '挂载通知离场' })

    await openSettings(h)
    const input = h.$('[data-rss-setting-input="refreshFeedsPerRound"]')
    assert.ok(input !== null, '前置：设置页有可编辑的数值行')
    input.focus()
    setControlValue(h.win, input, '9')
    input.blur()
    await h.waitFor(() => h.$('[data-rss-setting-error="refreshFeedsPerRound"]') !== null,
      { label: '保存失败的就地红字' })

    const inline = h.$('[data-rss-setting-error="refreshFeedsPerRound"]').textContent
    assert.match(inline, /保存失败：/, 'N9：就地红字必须说明保存失败')
    assert.match(inline, /当前生效值仍是 20/, 'N9：就地红字仍带「当前生效值」')
    assert.equal(h.store.get().notices.length, 0, 'N9：设置页保存失败不发通知（D11 一次失败一处说）')
    assert.equal(h.$$('[data-rss-notice]').length, 0, 'N9：[data-rss-notice] 计数必须为 0')
    assert.equal(h.$('[data-rss-load-error]'), null, 'N9：保存失败也不是取数失败，不写常驻 loadError')
  } finally {
    h.cleanup()
  }
})

test('N12 订阅管理页：同一条通知只渲染一次（FeedsView 不再二次渲染）', skip, async () => {
  const h = await mount({ items: [{ id: 'a1', feedId: 'f1', title: 'A' }] })
  try {
    h.store.toggleFeeds()
    await h.waitFor(() => h.$('[data-rss-add-input]') !== null, { label: '订阅管理页上屏' })
    await h.settle()
    // 挂载时的轮转轮信息通知与本例无关：先清空，保证「[data-rss-notice] 计数 1」说的是这一条。
    // 离场副本要 150ms 才摘掉，等它真的从 DOM 消失，否则计数会把残影也算进来。
    h.store.clearNotices()
    await h.waitFor(() => h.$$('[data-rss-notice]').length === 0, { label: '挂载通知离场' })

    const message = '已把文件夹「旧名」改名为「新名」'
    await h.store.renameFolder('旧名', '新名')
    await h.settle()
    assert.equal(h.store.get().view, 'feeds', '前置：动作发生时仍停在订阅管理页')

    assert.equal(liveNotices(h).length, 1, '全局浮层里只有这一条通知')
    assert.equal(h.$$('[data-rss-notice]').length, 1, '[data-rss-notice] 计数必须是 1')
    assert.deepEqual(h.$$('[data-rss-notice-message]').map((node) => node.textContent), [message],
      '[data-rss-notice-message] 文本唯一')
    // 旧的 FeedsView notice 行没有 data-rss-notice 标记，只看计数抓不到它回归；按整页文本出现次数兜住。
    assert.equal(h.win.document.body.textContent.split(message).length - 1, 1,
      '同一条通知在订阅管理页 DOM 里只出现一次')
  } finally {
    h.cleanup()
  }
})

test('N7 DOM overview 首屏取数失败：常驻红条 data-rss-load-error，且不弹通知、不自动消失', skip, async () => {
  const h = await mount({ items: [{ id: 'a1', feedId: 'f1', title: 'A' }] })
  try {
    // 挂载自己会走一次 load('refresh')，FR-03 02 起它也会入队一条信息通知；先清掉，保证断言只说本例。
    h.store.clearNotices()
    await h.waitFor(() => h.$$('[data-rss-notice]').length === 0, { label: '挂载通知离场' })

    h.setOverviewFailure('概览加载失败')
    await h.store.load('overview')
    await h.settle()

    // RpcError.message 的既有形状是 `code: message`（rpc-error.ts 注释），界面照旧显示整句。
    assert.equal(h.store.get().loadError, 'internal: 概览加载失败', 'store 必须记下取数失败')
    const bar = h.$('[data-rss-load-error]')
    assert.ok(bar !== null, 'N7：取数失败必须在主栏渲染常驻红条')
    assert.equal(bar.getAttribute('role'), 'alert', '常驻红条要让读屏立即播报')
    assert.match(bar.className, /dsh-rss-status--error/, '沿用旧全局状态条的样式')
    assert.equal(bar.textContent, 'internal: 概览加载失败')
    assert.equal(h.$$('[data-rss-notice]').length, 0, 'N7：取数失败不许弹通知')

    // 常驻：不设定时器、不自动消失 —— 推进假时钟一分钟后仍在。
    h.clock.advance(60_000)
    await h.settle()
    assert.equal(h.$('[data-rss-load-error]')?.textContent, 'internal: 概览加载失败', '常驻红条不自动消失')

    h.setOverviewFailure(undefined)
    await h.store.load('overview')
    await h.settle()
    assert.equal(h.store.get().loadError, undefined, '同类取数成功清空 store 字段')
    assert.equal(h.$('[data-rss-load-error]'), null, '同类取数成功清空常驻红条')
  } finally {
    h.cleanup()
  }
})

test('N10 源包保存成功走 success 通知；视图顶部不再出现旧 notice；explore.receipt 仍在按钮旁', skip, async () => {
  const h = await mount({ items: [{ id: 'a1', feedId: 'f1', title: 'A' }] })
  try {
    h.store.clearNotices()
    await h.waitFor(() => h.$$('[data-rss-notice]').length === 0, { label: '挂载通知离场' })

    h.store.openSourcePack()
    await h.waitFor(() => h.$('[data-rss-pack-page]') !== null, { label: '精选源视图上屏' })
    await h.settle()
    await h.store.removeSourcePackEntry(SOURCE_PACK_ENTRY.url)
    await h.settle()

    const notices = liveNotices(h)
    assert.equal(notices.length, 1, '保存成功只产生一条通知')
    assert.equal(notices[0].getAttribute('data-rss-notice-level'), 'success', 'N10：源包保存成功走 success')
    assert.equal(notices[0].querySelector('[data-rss-notice-message]')?.textContent, '已删除',
      '文案原样搬运（D9）')
    assert.equal(h.$('[data-rss-pack-notice]'), null, 'N10：视图顶部旧 notice 行必须删除')
    assert.equal(h.$('[data-rss-pack-error]'), null, '成功路径不出现错误条')

    // 「已添加 ✓」是行内回执不是通知：仍留在探索表单的按钮旁。
    h.store.openExplore()
    await h.waitFor(() => h.$('[data-rss-explore-row]') !== null, { label: '探索目录上屏' })
    await h.settle()
    h.store.selectExploreRoute(EXPLORE_ROUTE)
    await h.settle()
    await h.store.buildExploreAddress()
    await h.waitFor(() => h.$('[data-rss-explore-url]') !== null, { label: '拼好的地址上屏' })
    await h.store.addExploreSubscription()
    await h.waitFor(() => h.$('[data-rss-explore-added]') !== null, { label: '已添加回执' })
    await h.settle()

    const receipt = h.$('[data-rss-explore-added]')
    assert.equal(receipt.textContent, '已添加 ✓')
    assert.ok(receipt.parentElement?.querySelector('[data-rss-explore-add]') !== null,
      'N10：回执必须仍在添加按钮旁（同一个 form-actions 容器）')
    assert.equal(h.store.get().notices.some((notice) => notice.message === '已添加 ✓'), false,
      '行内回执不迁通知（§3.1 / D3）')
  } finally {
    h.cleanup()
  }
})
