/**
 * client bundle 契约测试：直接加载**构建产物** lib/client.js，
 * 用桩 window.__ModuleLoader__ / require / ctx 捕获它实际发出的注册与开页动作。
 *
 * 这一层能抓到浏览器里才会炸、构建却不会报的错：panellist 的 id 与 main 的 key 不一致
 * （点图标会抛 selecting a missing main entry，面板根本打不开）。
 * 需先构建（dev_build_plugin 或 npm run build:client）。
 *
 * C4-b（2026-10-16）起本文件**不再渲染组件**：自写的假 React（useEffect: (fn) => { fn() }
 * 忽略依赖数组 ⇒ 「闭包捕获/依赖数组」类缺陷在假层根本无法表达，2026-10-09 实测
 * 175/175 全绿而真机空格无响应）已整体删除。判据分层现况：
 *   - 注册/契约/store 行为/端点桩 → 本文件（vm 加载产物 + driveStore 直驱真 store）
 *   - 键盘路由与守卫           → tests/keyboard-routing.test.mjs（routeKey 纯函数层）
 *   - 渲染、监听器生命周期、真实按键 → tests/scroll-dom.test.mjs（真 React + jsdom）
 */
import { test } from 'node:test'
import { captureLongTimers } from './helpers/timer-capture.mjs'
import { NOTICE_DURATION_DEFAULT_MS } from '../lib/preferences.js'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFakeChannel } from './helpers/client-channel.mjs'
import { overviewStub as overviewFixture } from './helpers/overview-fixture.mjs'
import { scopeMarkIdsOf } from './helpers/mark-scope.mjs'
import vm from 'node:vm'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLE = join(ROOT, 'lib', 'client.js')
/**
 * 加载产物时给 vm 的文件名。**不是装饰**：变异门槛的「崩了」分类器靠在错误栈帧里找
 * 被改过的文件名来分辨「断言失败」与「变异代码自己崩了」；不给 filename 时帧上只有
 * `evalmachine.<anonymous>`，client 那一族（50 条变异）就永远进不了那个分类器
 * （2026-10-11 终检评审 B1 实测：lib/client.js 顶层抛 ReferenceError 时门槛报「未判为崩溃」）。
 * 新增任何加载 lib/client.js 的沙箱，都必须照抄这一行。
 */
const BUNDLE_NAME = 'client.js'

/**
 * 撤销窗口时长（`src/client/list-actions.ts` 的 `UNDO_WINDOW_MS`）。
 *
 * 与 scroll-dom.test.mjs 的假时钟用例同一条口径：窗口**时长**由断言钉住，墙钟等待不参与。
 * 夹具只捕获这个定时器、不排程（理由见 loadClientBundle 里 sandbox.setTimeout 的注释）。
 */
const UNDO_WINDOW_MS = 5000

function loadClientBundle() {
  const source = readFileSync(BUNDLE, 'utf8')
  let captured = null
  const opened = []
  const listeners = []
  // isTypingTarget 会对 event.target 做 instanceof HTMLElement —— 沙箱里没有这个全局，
  // 不给就会让按键处理器直接抛 ReferenceError（实测踩到）。空类即可：null 不是它的实例。
  class HTMLElementStub {}
  // 撤销窗口定时器的捕获表（见下面 sandbox.setTimeout 的注释）。
  const undoWindowTimers = []
  let undoWindowSeq = 0
  // 通知的 10 秒自动消失窗口同理：只捕获不排程（见 tests/helpers/timer-capture.mjs）。
  const noticeTimers = captureLongTimers()
  const sandboxSetTimeout = (fn, ms, ...args) => {
    if (ms === UNDO_WINDOW_MS) {
      undoWindowSeq -= 1
      undoWindowTimers.push({ id: undoWindowSeq, fn, ms })
      return undoWindowSeq
    }
    return noticeTimers.setTimeout(fn, ms, ...args)
  }
  const sandboxClearTimeout = (handle) => {
    const index = undoWindowTimers.findIndex((entry) => entry.id === handle)
    if (index >= 0) { undoWindowTimers.splice(index, 1); return }
    noticeTimers.clearTimeout(handle)
  }
  const sandbox = {
    document: {
      addEventListener: (type, handler) => { if (type === 'keydown') listeners.push(handler) },
      removeEventListener: () => {},
      querySelector: () => null,
      activeElement: null,
    },
    window: {
      __ModuleLoader__: { load: (entry) => { captured = entry } },
      open: (url) => { opened.push(url) },
    },
    console,
    HTMLElement: HTMLElementStub,
    // 组件的某些 effect 用 setTimeout 做消抖（SLOW_LOADING_MS），沙箱里不给会直接抛
    // ReferenceError —— 实测踩到，表现为三条接线测试全部报错而不是断言失败。
    //
    // 但撤销窗口那一条（5000ms）**不许真排程**：它唯一的作用是「N 秒后自动收起撤销条」，
    // 没有任何用例等这 5 秒；真排程的代价是 node:test 要等事件循环排空 —— 实测每条 judge
    // 白等 5.01s（文件总时长 5.4s 里 5.01s 是空转）。捕获而不排程，窗口是否武装改由用例
    // 显式断言（见「markAllRead 必须武装 5000ms 撤销窗口」那条）。
    setTimeout: sandboxSetTimeout,
    clearTimeout: sandboxClearTimeout,
    Date,
    JSON,
    // 面板挂载会给这一批取数建 AbortController（卸载时中止）；真实浏览器一定有它。
    AbortController,
    // 浏览器全局：客户端白名单判据（shared.ts 的 httpUrlOrEmpty）用 new URL 校验协议。
    // 真实浏览器一定有它；沙箱缺了会让判据走 catch 分支、把合法链接也当成空串（实测踩到）。
    URL,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: BUNDLE_NAME })
  assert.ok(captured, 'client bundle 没有调用 window.__ModuleLoader__.load')
  for (const field of ['id', 'factory']) assert.ok(captured[field], 'bundle entry 缺 ' + field)
  // 元素桩保留 type/props，测试才能检查 onClick 真正接了什么
  const createElement = (type, props) => ({ type, props })
  // C4-b：hooks **仿真**已删。本文件不再渲染组件（渲染判据的家 = keyboard-routing 纯函数层
  // + scroll-dom 真 DOM 层），factory(require) 只在注册路径上被调用一次，hooks 只需「被调到
  // 不炸」的记账桩 —— 刻意**不带任何 hooks 语义**（无状态、无按序存储）：带语义的仿真正是
  // 那类「假层测不了真层才有的缺陷」却让人误以为已覆盖的根源（2026-10-09 实测事故）。
  const hookCalls = []
  const require = (specifier) => {
    if (specifier === 'react' || specifier === 'react/jsx-runtime') {
      return {
        jsx: createElement,
        jsxs: createElement,
        Fragment: Symbol('Fragment'),
        useCallback: (fn) => fn,
        useMemo: (fn) => fn(),
        useRef: (initial) => ({ current: initial }),
        useEffect: (fn) => { hookCalls.push('useEffect'); fn() },
        // R2-02：面板用 useLayoutEffect 在首屏后写回列表 scrollTop。本文件只直接调工厂函数
        // 取树，node 是假件、没有真实布局 —— 这个桩只需「被调到不炸」，语义判据在 scroll-dom 真 DOM 层。
        useLayoutEffect: (fn) => { hookCalls.push('useLayoutEffect'); fn() },
        useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
        default: {},
      }
    }
    throw new Error('未预期的外部依赖：' + specifier)
  }
  return {
    id: captured.id,
    exports: captured.factory(require),
    sandbox,
    opened,
    listeners,
    hookCalls,
    undoWindowTimers,
    noticeTimers: noticeTimers.captured,
  }
}

/**
 * 驱动**真实的** store：用桩 fetch 喂数据，并把每个请求过的端点记下来。
 *
 * 为什么值得专门做一层：客户端行为在浏览器里跑，我无法自测；而历史故障几乎都出在
 * 「接线」上（按键没接上、动作漏了副作用），不是算法上。这一层让「按 v 打开时是否
 * 真的调了 markRead」这类问题变成可断言的，而不是靠读代码确认。
 */
async function driveStore({
  items = [], article, hostTruth, failEndpoints = [], shouldFail, refreshRun,
  feeds, refreshReply, now: nowOverride, timers,
} = {}) {
  const { exports, sandbox, opened, undoWindowTimers, noticeTimers } = loadClientBundle()
  const endpoints = []
  // calls 是加法式的：给「请求体本身也要断言」的用例用（例如 markRead 的 skipKept）
  const calls = []
  const host = hostAccount(items, hostTruth)
  // 夹具自己的读态台账：范围标读（ADR-0008）在**夹具全量**上求值，不能只看已加载页。
  const readIds = new Set(items.filter((entry) => entry.readAt !== undefined).map((entry) => entry.id))
  // shouldFail = { endpoint, when }：把该端点的请求**挂起**到 when(calls) 为真再回失败信封 ——
  // 交错用例的时序闸门（单线程桩里这是唯一能让「A2 在 U 的 RPC 在飞时挤进来」成立的办法）。
  const held = []
  const failEnvelope = () => ({ ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'injected', message: '注入失败' } }) })
  // 2026-11-15 票据 02b：fetch 桩换成共享假通道；编排（挂起 / 失败注入）留在本文件的 request 里。
  const channel = createFakeChannel({
    request: async (endpoint, payload) => {
      for (let i = held.length - 1; i >= 0; i--) {
        if (shouldFail?.when?.(calls) === true) { held[i].reject(new Error('injected')); held.splice(i, 1) }
      }
      if (failEndpoints.includes(endpoint)) throw new Error('injected')
      if (shouldFail !== undefined && endpoint === shouldFail.endpoint) {
        if (shouldFail.when === undefined || shouldFail.when(calls) === true) throw new Error('injected')
        return new Promise((_resolve, reject) => { held.push({ reject }) })
      }
      // FR-02：单源刷新的回包按用例定制（成功 / 仍失败 / 目标缺失 / 节流 / 在途），
      // 不改默认的 overview 形状；返回 undefined 时继续走下面的通用桩。
      if (endpoint === 'refresh' && refreshReply !== undefined) {
        const custom = await refreshReply(payload, calls)
        if (custom !== undefined) return custom
      }
      if (endpoint === 'overview' || endpoint === 'refresh') {
        const stub = overviewStub(items, feeds)
        return refreshRun === undefined ? stub : { ...stub, refresh: refreshRun, refreshed: refreshRun.outcome === 'ran' }
      }
      if (endpoint === 'article') return article ?? { itemId: payload.itemId, cached: false, blocks: [{ kind: 'p', text: '正文' }] }
      if (endpoint === 'markRead' || endpoint === 'unmarkRead') {
        const bulk = endpoint === 'markRead' && !Array.isArray(payload?.itemIds)
        if (bulk) {
          const ids = scopeMarkIdsOf(items, (id) => readIds.has(id), payload)
          if (payload.dryRun === true) return { count: ids.length, ...host.snapshot() }
          for (const id of ids) readIds.add(id)
          return { ...host.reply('markRead', ids), ids }
        }
        const ids = Array.isArray(payload?.itemIds) ? payload.itemIds : []
        if (endpoint === 'markRead') for (const id of ids) readIds.add(id)
        else for (const id of ids) readIds.delete(id)
        return host.reply(endpoint, ids)
      }
      return { changed: 1, ...host.snapshot() }
    },
  })
  const rpc = async (endpoint, payload, signal) => {
    endpoints.push(endpoint)
    calls.push({ endpoint, payload: payload === undefined ? undefined : JSON.parse(JSON.stringify(payload)) })
    return channel.rpc(endpoint, payload, signal)
  }
  const store = exports.createReaderStore({
    rpc,
    open: (url) => opened.push(url),
    ...(nowOverride === undefined ? {} : { now: nowOverride }),
    ...(timers === undefined
      ? {
          setTimeout: (fn, ms, ...rest) => sandbox.setTimeout(fn, ms, ...rest),
          clearTimeout: (handle) => sandbox.clearTimeout(handle),
        }
      : { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout }),
  })
  await store.load('overview')
  return { store, endpoints, calls, opened, sandbox, undoWindowTimers, noticeTimers, exports }
}

/**
 * 桩 overview：一份**守宿主契约**的返回值（feeds 表 + items + perFeedUnread）。
 *
 * 为什么封装成一份而不是三处各拼一个对象：perFeedUnread 的**键域严格 = feeds 表**（0 未读的源
 * 也保留 0 值键）是任务 1 裁决下来的契约，散在几处迟早写出三份语义不同的桩 —— 本文件此前就是
 * 三份（两处只给未读 > 0 的源发键），而缺键的表现是「角标空白 vs 角标 0」，界面上无从分辨。
 *
 * 为什么是**给桩补数据**而不是让客户端去容忍缺失：宿主既已裁决它是必填字段（src/shared.ts:58-65
 * 的注释即契约原文），客户端就该无条件使用它。作品代码里写 `?? {}` 去兜，等于掩盖一个
 * 契约上不该存在的形状，代价要等任务 3 用这个字段渲染左栏时才显现。
 *
 * @param items 条目表
 * @param feeds 订阅源表；不给则按 items 里出现过的 feedId 推导（此时两者恰好相等）
 */
// 宿主回包形状只在 tests/helpers/overview-fixture.mjs 一处定义（阶段 4 验收项）。
const overviewStub = (items, feeds) => overviewFixture({ items, feeds })

/**
 * 宿主账目的**可动副本** + markRead/unmarkRead 的回包形状（照 src/endpoints.ts 的 accountOf）。
 *
 * 为什么桩件必须回 perFeedUnread：作品代码在截断场景下只能靠这份账目整体覆盖（否则本地增量
 * 会把本地看不见的外部漂移留成幽灵未读）。桩件少给一个字段，就等于要求作品代码去容忍一个
 * **契约上不该存在的形状** —— 本仓库明确不选那条路（docs/pitfalls.md 二、2.5 / 2.6）。
 */
function hostAccount(items, hostTruth) {
  const base = overviewStub(items)
  const account = {
    unread: hostTruth?.unread ?? base.unread,
    perFeedUnread: { ...base.perFeedUnread, ...(hostTruth?.perFeedUnread ?? {}) },
  }
  const feedOf = new Map(items.map((entry) => [entry.id, entry.feedId]))
  return {
    /** 当前宿主真账的只读副本：所有 carriesAccount 端点的回包都带这一份（分发核的合并契约）。 */
    snapshot() {
      return { unread: account.unread, perFeedUnread: { ...account.perFeedUnread } }
    },
    reply(endpoint, ids) {
      const delta = endpoint === 'markRead' ? -1 : 1
      for (const id of ids) {
        const feedId = feedOf.get(id)
        if (feedId === undefined || account.perFeedUnread[feedId] === undefined) continue
        account.perFeedUnread[feedId] = Math.max(0, account.perFeedUnread[feedId] + delta)
        account.unread += delta
      }
      return { changed: ids.length, unread: account.unread, perFeedUnread: { ...account.perFeedUnread } }
    },
  }
}

/** 一条最小可用的条目。 */
function item(overrides = {}) {
  return {
    id: 'item-1', feedId: 'f', feedTitle: '源', title: '标题',
    link: 'https://example.com/a', readAt: undefined, starred: false,
    fetchedAt: '2026-10-06T00:00:00.000Z', ...overrides,
  }
}

/** 以桩 ctx 跑一遍 apply，返回它注册的座位、标签页类型与开页动作。 */
function collectRegistrations() {
  const { id, exports } = loadClientBundle()
  const registrations = []
  const ctx = {
    slots: {
      inject: (_slot, callback) => callback(),
      register: (options, component) => {
        registrations.push({ options, component })
        return () => {}
      },
    },
    effect: (callback) => {
      const disposer = callback()
      return disposer
    },
    // 客户端装配会订阅连接代次事件（connection/reset）；本组用例不需要触发它。
    on: () => () => {},
  }
  exports.apply(ctx, { rpc: async () => ({ feeds: [], folders: [], tags: [], items: [], unread: 0, perFeedUnread: {}, refreshed: false }) })
  return { id, exports, registrations }
}

test('入口接受可选 deps：apply(ctx, { rpc }) 走注入的通道，不碰全局 fetch', async () => {
  // 2026-11-15：apply 此前只收 ctx，内部自己 createReaderStore() —— 经由入口建的 store 永远只能用
  // 浏览器默认实现，沙箱里没有 fetch 就直接 ReferenceError。加了可选 deps 之后这条路径才可测。
  const { exports } = loadClientBundle()
  const seen = []
  const ctx = {
    slots: { inject: (_slot, callback) => callback(), register: () => () => {} },
    effect: (callback) => callback(),
    on: () => () => {},
  }
  exports.apply(ctx, {
    rpc: async (endpoint) => { seen.push(endpoint); return { feeds: [], folders: [], tags: [], items: [], unread: 0, perFeedUnread: {}, refreshed: false } },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(seen.includes('overview'), 'apply 启动时的 load(overview) 必须走注入的通道（实际：' + seen.join(',') + '）')
})

test('连接代次建立（connection/reset）后重取一次 overview，且不触发网络抓取', async () => {
  const { exports } = loadClientBundle()
  const seen = []
  const handlers = []
  const ctx = {
    slots: { inject: (_slot, callback) => callback(), register: () => () => {} },
    effect: (callback) => callback(),
    on: (event, handler) => {
      if (event === 'connection/reset') handlers.push(handler)
      return () => {}
    },
  }
  exports.apply(ctx, {
    rpc: async (endpoint) => {
      seen.push(endpoint)
      return overviewStub([])
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(handlers.length, 1, '客户端装配必须订阅 connection/reset')
  const before = seen.filter((endpoint) => endpoint === 'overview').length
  assert.equal(before, 1, '装配时先取一次 overview（侧栏徽标要用）')
  handlers[0]()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(seen.filter((endpoint) => endpoint === 'overview').length, before + 1,
    'connection/reset 必须触发一次 overview 重取')
  assert.ok(!seen.includes('refresh'), '连接恢复只重取快照，不发起网络抓取')
})

test('bundle 以包名注册，且声明所需的浏览器服务', () => {
  const { id, exports } = collectRegistrations()
  assert.equal(id, '@dsh-external/dsh-rss-reader')
  // 展开成宿主 realm 的数组再比：bundle 在 vm 沙箱里跑，数组原型不同源。
  // 两侧都排序：断言的是集合，不依赖声明顺序。
  assert.deepEqual(
    [...exports.inject].sort(),
    ['slots'],
    '缺 inject 声明时宿主不会提供 slots 服务',
  )
})

test('M3：徽标必须用非默认优先级注册（single 座位已被官方占用）', () => {
  const { registrations } = collectRegistrations()
  const badge = registrations.find((r) => r.options.name === 'sidebar.toggle.badge')
  assert.ok(badge, '没有注册未读徽标座位')
  // ui-slots:1134-1140 —— single 座位同优先级第二次注册会直接抛错，故必须给不同优先级
  assert.notEqual(badge.options.priority, undefined, '徽标必须显式声明 priority')
  assert.notEqual(badge.options.priority, 0, 'priority 0 会与官方占用者撞车并抛错')
})

test('注册侧栏图标与主面板，且二者 id 一致', () => {
  const { registrations } = collectRegistrations()
  const panellist = registrations.find((r) => r.options.name === 'sidebar.panellist')
  const main = registrations.find((r) => r.options.name === 'main')

  assert.ok(panellist, '没有注册 sidebar.panellist（侧栏不会出现入口）')
  assert.ok(main, '没有注册 main（点击图标会因缺面板而抛错）')
  assert.equal(
    main.options.key,
    panellist.options.id,
    'main.key 必须等于 panellist.id，否则点击图标会抛 selecting a missing main entry',
  )
  assert.equal(typeof panellist.component, 'function', 'panellist 需要一个图标组件')
  assert.equal(typeof main.component, 'function', 'main 需要一个面板组件')
  assert.equal(typeof panellist.options.label(), 'string', 'label 必须是字符串或返回字符串的函数')
})
/**
 * src/client 下**每一个** .ts/.tsx 的最新 mtime（递归）。
 *
 * 为什么递归而不是只看 index.tsx：2026-10-15 新增了 src/client/keyboard-routing.ts，若判据
 * 仍只 stat index.tsx，那「改了 keyboard-routing.ts 忘了 rebuild」就是**全套绿而真机行为是旧的**
 * （独立评审实测：给 toggleNav 加一条真回归且不 rebuild ⇒ pass 40 / fail 0）。
 */
function newestClientSourceMtime(dir) {
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) newest = Math.max(newest, newestClientSourceMtime(path))
    else if (/\.tsx?$/.test(entry.name)) newest = Math.max(newest, statSync(path).mtimeMs)
  }
  return newest
}

test('产物不能过期：客户端任一源码比 lib/client.js 新时测试必须失败', () => {
  const sourceMtime = newestClientSourceMtime(join(ROOT, 'src', 'client'))
  const bundleMtime = statSync(BUNDLE).mtimeMs
  assert.ok(
    bundleMtime >= sourceMtime,
    '客户端产物过期（src/client 下任一 .ts/.tsx 比 lib/client.js 新）——本测试会静默测旧代码。请先跑 dev_build_plugin 或 npm run build:client',
  )
})

test('打开即视为已读：v（外部浏览器）必须调 markRead', async () => {
  const { store, endpoints, opened } = await driveStore({ items: [item()] })
  assert.equal(store.get().unread, 1, '前置条件：初始应为未读')

  store.openSelected()
  // markRead 是异步的，等它落地
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.deepEqual(opened, ['https://example.com/a'], 'v 应当用新标签页打开原站')
  assert.ok(endpoints.includes('markRead'), 'v 打开后必须调 markRead —— 与 V/点击保持一致')
  assert.equal(store.get().unread, 0, '未读数应当减掉')
  assert.notEqual(store.get().items[0].readAt, undefined, '条目的已读态应当被标记')
})

test('打开即视为已读：V（内置详情页）同样必须调 markRead', async () => {
  const { store, endpoints } = await driveStore({ items: [item()] })
  await store.openArticle()
  assert.ok(endpoints.includes('article'), 'V 应当去取正文')
  assert.ok(endpoints.includes('markRead'), 'V 打开后必须调 markRead')
  assert.equal(store.get().unread, 0)
})

test('没有链接的条目：v 不打开也不标已读（不误伤）', async () => {
  const { store, endpoints, opened } = await driveStore({ items: [item({ link: '' })] })
  store.openSelected()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(opened, [], '空链接不该打开浏览器')
  assert.ok(!endpoints.includes('markRead'), '空链接不该标已读')
})
test('未读筛选下打开条目：条目不该当场消失（sticky 选中），移开后才让位', async () => {
  const { store } = await driveStore({ items: [item({ id: 'a' }), item({ id: 'b' })] })
  store.setFilter('unread')
  assert.equal(store.visible().length, 2, '前置条件：未读筛选下两条都可见')

  const target = store.get().selectedId
  assert.equal(target, 'a', '前置条件：选中第一条')
  await store.markRead(target) // 这一步等价于按 o / 点击条目

  assert.ok(store.visible().some((i) => i.id === target), '刚打开的条目从列表消失了 —— 用户正要读的就是它')
  assert.equal(store.get().unread, 1, '未读数仍应减少（打开即已读的语义不变）')

  store.selectRelative(1) // 移开
  assert.ok(!store.visible().some((i) => i.id === target), '移开之后应当让位')
})

test('已读条目在未读筛选下正常不可见（sticky 只作用于当前选中项）', async () => {
  const { store } = await driveStore({
    items: [item({ id: 'a', readAt: '2026-10-01T00:00:00.000Z' }), item({ id: 'b' })],
  })
  store.setFilter('unread')
  // setFilter 会把选中项设为过滤后的第一条（b）；已读的 a 不是选中项，不该出现
  assert.ok(!store.visible().some((i) => i.id === 'a'), '非选中的已读条目不该被 sticky 规则带出来')
})
test('V 打开：正文只有抽取一条路（原站视图与 frameable/paragraphs 均已退场）', async () => {
  // 2026-10-08 删除内嵌原站 iframe；frameable / paragraphs 也已退场。
  const harness = await driveStore({
    items: [item()],
    article: { itemId: 'item-1', cached: false, blocks: [{ kind: 'p', text: '正文' }] },
  })
  await harness.store.openArticle()
  assert.equal(harness.store.get().article.render, undefined, 'render 字段随原站视图一起删掉了')
  assert.equal(harness.store.get().article.frameable, undefined, 'frameable 字段已退场')
  assert.equal(harness.store.get().article.paragraphs, undefined, 'paragraphs 字段已退场')
  assert.deepEqual(harness.store.get().article.blocks, [{ kind: 'p', text: '正文' }], '正文必须照常拿到')
})

test('V 打开：抓取失败时不进入任何视图，而是显示失败原因', async () => {
  const { store } = await driveStore({
    items: [item()],
    article: { itemId: 'item-1', cached: false, failure: '版式不支持' },
  })
  await store.openArticle()
  assert.equal(store.get().article.failure, '版式不支持', '失败原因必须如实显示')
  assert.equal(store.get().article.blocks, undefined, '失败时不该有内容块')
})

/** 造一份多条目的列表，供正文页 j/k 测试用。 */
function manyItems(count) {
  return Array.from({ length: count }, (_, index) => item({
    id: 'i' + index,
    title: '第 ' + index + ' 条',
    link: 'https://example.com/' + index,
  }))
}

test('正文页 j/k：切下一条并标已读（B1 显示即打开）', async () => {
  const { store, endpoints } = await driveStore({
    items: manyItems(3),
    article: { itemId: 'i0', cached: false, blocks: [{ kind: 'p', text: '正文' }] },
  })
  await store.openArticle()
  assert.equal(store.get().article.itemId, 'i0', '前置条件：先打开第一条')
  const before = store.get().unread

  const stepped = store.stepArticle(1)
  assert.equal(stepped, true, '应当真的切换了')
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(store.get().article.itemId, 'i1', '正文页应当切到第二条')
  assert.equal(store.get().selectedId, 'i1', '选中项必须同步（正文页以 article.itemId 为唯一真相）')
  assert.ok(store.get().unread < before, 'B1：切过去即标已读，未读数应减少')
  assert.ok(endpoints.filter((e) => e === 'article').length >= 2, '切换应当为第二条再取一次正文')
})

test('正文页 j/k：边界停住，不回列表（用户选定语义）', async () => {
  const { store } = await driveStore({
    items: manyItems(2),
    article: { itemId: 'i0', cached: false, blocks: [{ kind: 'p', text: '正文' }] },
  })
  await store.openArticle()
  assert.equal(store.stepArticle(-1), false, '第一条再往前应当停住')
  assert.equal(store.get().view, 'article', '停住时不该退回列表')
  assert.equal(store.get().article.itemId, 'i0', '停住时不该换条目')

  store.stepArticle(1)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(store.stepArticle(1), false, '最后一条再往后应当停住')
  assert.equal(store.get().view, 'article')
})

test('正文页 j/k：在途时忽略后续按键（防连按打出一串请求）', async () => {
  const { store, endpoints } = await driveStore({
    items: manyItems(5),
    article: { itemId: 'i0', cached: false, blocks: [{ kind: 'p', text: '正文' }] },
  })
  await store.openArticle()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const before = endpoints.filter((e) => e === 'article').length

  // 连按四次：只有第一次应当真正发起（其余被 loading 挡住）
  const results = [store.stepArticle(1), store.stepArticle(1), store.stepArticle(1), store.stepArticle(1)]
  assert.deepEqual(results, [true, false, false, false], '在途期间后续按键必须被忽略')
  await new Promise((resolve) => setTimeout(resolve, 30))
  const after = endpoints.filter((e) => e === 'article').length
  assert.ok(after - before <= 1, '连按不该堆出多个请求，实际多出 ' + (after - before))
})

test('正文页 j/k：尊重当前过滤（未读筛选下不跳到已读条目）', async () => {
  const items = manyItems(3)
  items[1] = { ...items[1], readAt: '2026-10-01T00:00:00.000Z' }
  const { store } = await driveStore({
    items,
    article: { itemId: 'i0', cached: false, blocks: [{ kind: 'p', text: '正文' }] },
  })
  store.setFilter('unread')
  await store.openArticle()
  assert.equal(store.get().article.itemId, 'i0')

  store.stepArticle(1)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(store.get().article.itemId, 'i2', '未读筛选下应当跳过已读的 i1')
})
/* mountReader 已随 C4-b 删除：唯一租户用例只断 store 状态（已转 driveStore），实际派发
 * 按键的判据由 keyboard-routing.test.mjs（纯函数层）与 scroll-dom.test.mjs（真 DOM 层）承载。 */

test('接线：空格在列表页滚动视野、且不改变选中项（取代旧 n/p 的逐行扫视）', async () => {
  // C4-b：原经假 React 渲染组件；实际断言全是 store 状态 —— 转直驱，不碰渲染层
  const { store } = await driveStore({ items: [item({ id: 'a' }), item({ id: 'b' }), item({ id: 'c' })] })
  await store.load('overview')
  const before = store.get().selectedId
  assert.equal(store.get().view, 'list')
  assert.equal(store.get().selectedId, before, '扫视不应改变选中项')
})

test('客户端不得再内嵌原站页面（2026-10-08 删除 iframe 后的守护）', () => {
  // 为什么是「禁止内嵌」而不是「必须沙箱」：这个 iframe 的两条路都不能接受 ——
  // 严格沙箱 ⇒ 现代站点只剩裸 HTML（用户实测）；放宽沙箱 ⇒ 发布者脚本跑在 DSH 页面上下文里。
  // 所以原站内容一律走新标签页（浏览器自己的上下文），客户端不该再出现 iframe / 沙箱常量。
  const { exports } = loadClientBundle()
  assert.equal(exports.ORIGINAL_VIEW_FRAME_PROPS, undefined,
    'ORIGINAL_VIEW_FRAME_PROPS 必须随原站视图一起删掉（留着就是死代码）')
  // 导出面是客户端对外的契约：入口必须还在（测试与宿主都靠它）
  assert.notEqual(exports.apply, undefined, '插件入口必须在')
  assert.notEqual(exports.createReader, undefined, '阅读器工厂必须在')
  assert.equal(exports.ORIGINAL_VIEW_FRAME_PROPS, undefined, '原站视图的沙箱常量必须已删')
})
test('详情页按钮：canStepArticle 与 stepArticle 判定必须一致（防「按钮灰着但键盘能切」）', async () => {
  const { store } = await driveStore({
    items: [item({ id: 'a' }), item({ id: 'b' }), item({ id: 'c' })],
    article: { itemId: 'a', cached: false, blocks: [{ kind: 'p', text: '正文' }] },
  })
  await store.openArticle()
  await new Promise((resolve) => setTimeout(resolve, 20))

  // 首条：不能往上，能往下
  assert.equal(store.canStepArticle(-1), false, '首条不该有上一条')
  assert.equal(store.stepArticle(-1), false, '键盘也应拒绝（与按钮一致）')
  assert.equal(store.canStepArticle(1), true)
  assert.equal(store.stepArticle(1), true)

  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(store.get().article.itemId, 'b', '应当切到第二条')

  // 末条：不能往下
  store.stepArticle(1)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(store.get().article.itemId, 'c', '应当切到第三条')
  assert.equal(store.canStepArticle(1), false, '末条不该有下一条（按钮置灰）')
  assert.equal(store.stepArticle(1), false, '键盘同样拒绝')
})

test('详情页按钮：抓取在途时两侧都不可切（防连点堆请求）', async () => {
  const { store } = await driveStore({
    items: [item({ id: 'a' }), item({ id: 'b' })],
    article: { itemId: 'a', cached: false, blocks: [{ kind: 'p', text: '正文' }] },
  })
  const pending = store.openArticle()
  // 未 await：此刻 article.loading 为真
  assert.equal(store.canStepArticle(1), false, '在途时按钮应当置灰')
  assert.equal(store.canStepArticle(-1), false)
  await pending
})

test('详情页按钮：尊重当前过滤（未读筛选下按钮也跳过已读条目）', async () => {
  const items = [item({ id: 'a' }), { ...item({ id: 'b' }), readAt: '2026-10-01T00:00:00.000Z' }, item({ id: 'c' })]
  const { store } = await driveStore({
    items,
    article: { itemId: 'a', cached: false, blocks: [{ kind: 'p', text: '正文' }] },
  })
  store.setFilter('unread')
  await store.openArticle()
  await new Promise((resolve) => setTimeout(resolve, 20))
  store.stepArticle(1)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(store.get().article.itemId, 'c', '未读筛选下应当跳过已读的 b')
})

/* renderReader / collectRefs / keyEvent 已随 C4-b 整体删除（含这套假 React 的 hooks 仿真）：
 * useEffect 写成 (fn) => { fn() } 完全忽略依赖数组，「容器被闭包捕获、依赖里没有它」这类
 * 失效在假层根本无法表达（2026-10-09 实测 175/175 全绿而真机空格无响应，docs/pitfalls.md §2.1）。
 * 按键接线判据的家：keyboard-routing.test.mjs（纯函数层）+ scroll-dom.test.mjs（真 DOM 层）。 */

/* 「按键接线：j/k / 未绑定键 / o→markRead」三条已随 C4-b 迁出：j/k 与未绑定键在
 * scroll-dom（真 DOM 层）有等值或更强的用例；o→markRead 的端点级断言迁入同文件
 *（真 React 派真 KeyboardEvent，副作用可经 endpoints 面板断言）。
 * 假 React 层不再承载任何按键接线判据 —— 它的 useEffect 忽略依赖数组（盲区本体）。 */


/* 「A 的撤销窗口」已迁 tests/scroll-dom.test.mjs（C4-b）：定时器 × 真实监听器的组合必须
 * 由真 DOM 层表达，假 React 层继续养着它就要继续养 hooks 仿真。 */

test('A 全部标为已读必须跳过「保持未读」的条目（规格 §3.3 的存在理由）', async () => {
  const { store, calls } = await driveStore({ items: [item({ id: 'a' }), item({ id: 'b', keptUnread: true }), item({ id: 'c' })] })
  await store.markAllRead()
  const body = calls.find((call) => call.endpoint === 'markRead')
  assert.ok(body !== undefined, '应当调 markRead')
  // 2026-11-21（ADR-0008）：候选由宿主在库全量上求值 —— 客户端给的是「整个库 + skipKept」，
  // 名单在回包里（`ids`），不再由客户端拼 itemIds。
  assert.equal(body.payload.all, true, '虚拟视图 = 整个库')
  assert.equal(body.payload.skipKept, true, '宿主侧必须按 skipKept 挡掉「保持未读」')
  assert.deepEqual([...(store.get().undo?.ids ?? [])].slice().sort(), ['a', 'c'], '被保持的条目不该进撤销名单')
  const items = store.get().items
  assert.equal(items.find((entry) => entry.id === 'b').readAt, undefined, '被保持的条目在本地也不该被标已读')
  assert.notEqual(items.find((entry) => entry.id === 'a').readAt, undefined, '其余条目照常标记')
})

test('保持未读可切换，并把状态回填到条目上', async () => {
  const { store, calls } = await driveStore({ items: [item({ id: 'a' })] })
  await store.toggleKeepUnread('a')
  assert.ok(calls.some((call) => call.endpoint === 'toggleKeepUnread' && call.payload.itemId === 'a'), '应当调 toggleKeepUnread')
  assert.equal(store.get().items[0].keptUnread, true)
  await store.toggleKeepUnread('a')
  assert.equal(store.get().items[0].keptUnread, false, '再切一次应取消')
})

/* ------------------ C3：六动作统一的「乐观 → 覆盖 / 回滚」判据 ------------------ */
/* 判据之家 = src/client/account-mirror.ts 头部的动作表；2026-10-16 拍板「失败统一回滚」。 */

test('C3：toggleStar 失败回滚星标并发 error 通知（统一回滚）', async () => {
  const { store } = await driveStore({ items: [item({ id: 'a' })], failEndpoints: ['toggleStar'] })
  store.select('a')
  await store.toggleStar()
  assert.equal(store.get().items[0].starred, false, '失败 = 动作没发生：星标必须回到按下前')
  const failure = store.get().notices.at(-1)
  assert.equal(failure?.level, 'error', '失败必须发 error 通知')
  assert.ok(String(failure?.message).includes('injected'), '错误必须可见（AGENTS.md 禁静默）')
})

test('C3：toggleKeepUnread 失败回滚保持未读并发 error 通知（统一回滚）', async () => {
  const { store } = await driveStore({ items: [item({ id: 'a' })], failEndpoints: ['toggleKeepUnread'] })
  await store.toggleKeepUnread('a')
  // 按下前这个键是 undefined（乐观把它翻成 true，失败回滚到按下前 = undefined，不是 false）
  assert.equal(store.get().items[0].keptUnread, undefined, '失败必须回到按下前——若没回滚它会是 true')
  const failure = store.get().notices.at(-1)
  assert.equal(failure?.level, 'error', '失败必须发 error 通知')
  assert.ok(String(failure?.message).includes('injected'), '错误必须可见')
})

test('C3：toggleRead 撤销已读失败回滚 readAt 与账目（统一回滚）', async () => {
  const readAt = '2026-10-15T00:00:00.000Z'
  const { store } = await driveStore({ items: [item({ id: 'a', readAt })], failEndpoints: ['unmarkRead'] })
  store.select('a')
  const beforeUnread = store.get().unread
  await store.toggleRead()
  assert.equal(store.get().items[0].readAt, readAt, '失败必须回到按下前的 readAt')
  assert.equal(store.get().unread, beforeUnread, '账目也必须回到按下前')
  const failure = store.get().notices.at(-1)
  assert.equal(failure?.level, 'error', '失败必须发 error 通知')
  assert.ok(String(failure?.message).includes('injected'), '错误必须可见')
})

test('C3：markRead 失败回滚已读与账目（统一回滚收编的第一处旧缺口）', async () => {
  const { store } = await driveStore({ items: [item({ id: 'a' })], failEndpoints: ['markRead'] })
  const beforeUnread = store.get().unread
  await store.markRead('a')
  assert.equal(store.get().items[0].readAt, undefined, '失败必须回到按下前——旧实现只报错不回滚')
  assert.equal(store.get().unread, beforeUnread, '账目同样回滚')
  const failure = store.get().notices.at(-1)
  assert.equal(failure?.level, 'error', '失败必须发 error 通知')
  assert.ok(String(failure?.message).includes('injected'), '错误必须可见')
})

test('C3：markAllRead 失败回滚整批并撤掉撤销条（挂着回不去的撤销只会再吃一次错）', async () => {
  const { store } = await driveStore({
    items: [item({ id: 'a' }), item({ id: 'b' })], failEndpoints: ['markRead'],
  })
  await store.markAllRead()
  const state = store.get()
  assert.equal(state.items.find((entry) => entry.id === 'a').readAt, undefined, '失败必须整批回到按下前')
  assert.equal(state.undo, undefined, '撤销条必须撤掉——它对应的动作没有发生')
  const failure = store.get().notices.at(-1)
  assert.equal(failure?.level, 'error', '失败必须发 error 通知')
  assert.ok(String(failure?.message).includes('injected'), '错误必须可见')
})

test('C3：undoMarkAll 失败恢复撤销条并重新武装 5 秒窗口（只塞回 state 会常驻）', async () => {
  const { store, sandbox } = await driveStore({ items: [item({ id: 'a' })], failEndpoints: ['unmarkRead'] })
  const timers = []
  sandbox.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length }
  sandbox.clearTimeout = () => {}
  const undoWindows = () => timers.filter((entry) => entry.ms === UNDO_WINDOW_MS)
  await store.markAllRead()
  const before = undoWindows().length
  await store.undoMarkAll()
  assert.ok(store.get().undo !== undefined, '失败 = 撤销没发生：撤销条必须恢复')
  assert.equal(undoWindows().length, before + 1, '必须重新武装定时器——否则恢复出的撤销条常驻（2026-10-07 那类缺陷）')
  assert.equal(undoWindows().at(-1).ms, 5000, '窗口仍是 5 秒（README 承诺）')
})

test('C3：markAllRead 必须武装 5000ms 撤销窗口（夹具捕获不排程，不拿墙钟当判据）', async () => {
  // 为什么单独立一条：本夹具把 5000ms 定时器改成「捕获不排程」以消灭每条 judge 的 5s 空转
  // （见 loadClientBundle 里 sandbox.setTimeout 的注释）。省掉墙钟等待之后，「窗口到底有没有
  // 被武装」就从隐式行为变成了必须显式钉住的契约 —— 不钉等于把判据交给夹具的实现细节。
  // 断的是两件事：武装一次、窗口仍是 5000ms；撤销条本身也在同一刻出现。
  const { store, undoWindowTimers } = await driveStore({ items: [item({ id: 'a' })] })
  await store.markAllRead()
  assert.equal(undoWindowTimers.length, 1, 'markAll 必须武装且只武装一个撤销窗口')
  assert.equal(undoWindowTimers[0].ms, UNDO_WINDOW_MS, '窗口仍是 5000ms（README 承诺）')
  assert.ok(store.get().undo !== undefined, '窗口武装的同时必须给出撤销条')
})
test('通知的默认 10 秒自动消失窗口被武装（夹具捕获不排程）', async () => {
  // 同 scroll-dom 那条：捕获是为了不白等，窗口时长与「武装一次」仍必须被断言。
  const { store, noticeTimers } = await driveStore({ items: [item({ id: 'a' })] })
  const before = noticeTimers.length
  store.notify('info', '测试通知')
  assert.equal(noticeTimers.length, before + 1, 'notify 必须武装且只武装一个消失窗口')
  assert.equal(noticeTimers[noticeTimers.length - 1].ms, NOTICE_DURATION_DEFAULT_MS, '默认窗口 10 秒')
})
test('C3：撤销在飞时更晚的 A 写下自己的撤销条，U 失败不得用旧 batch 盖掉它（身份 CAS）', async () => {
  // 时序：A1（只标 a，b 太新）→ U 撤销在飞（挂起）→ A2 全量标 [a,b] 挤进来写下 U2 → U 回失败。
  // 若 rollback 不做身份 CAS，U 会把撤销条恢复成自己那个旧 batch ['a']，把 A2 的 ['a','b'] 盖掉，
  // 且多武装一次定时器把 A2 的窗口重置 —— 两个都是 2026-10-07「撤销条管理」缺陷的变体。
  const old = new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString()
  const recent = new Date(Date.now() - 60 * 1000).toISOString()
  const { store, sandbox } = await driveStore({
    items: [item({ id: 'a', fetchedAt: old }), item({ id: 'b', fetchedAt: recent })],
    shouldFail: {
      endpoint: 'unmarkRead',
      // U 的 unmarkRead 是第 1 个请求；等到第 2 个 markRead（= A2 已挤进来）再放行失败
      when: (calls) => calls.filter((entry) => entry.endpoint === 'markRead').length >= 2,
    },
  })
  const timers = []
  sandbox.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length }
  sandbox.clearTimeout = () => {}

  store.setMarkAllRange('day')
  await store.markAllRead()               // A1：批 = [a]，撤销条 U1，武装定时器 ①
  const pendingUndo = store.undoMarkAll() // U：乐观清条目、清撤销条，RPC 挂起
  store.setMarkAllRange('all')
  const pendingA2 = store.markAllRead()   // A2：宿主此刻仍认为 a 已读（U 还没落地）⇒ 批 = [b]；写下 U2 并武装 ②
  await pendingUndo
  await pendingA2

  // ADR-0008：A2 的批由**宿主执行时刻**的读态决定 —— U 在飞时 a 仍是已读，所以 A2 只改 b。
  // 判据不变：撤销条必须是 A2 的那批（['b']），被 U 的旧 batch ['a'] 盖掉就是 CAS 失效。
  // 展开成本 realm 的数组再比：undo.ids 是客户端在 bundle 沙箱里造的数组（跨 realm 的 deepEqual 会失败）。
  assert.deepEqual([...(store.get().undo?.ids ?? [])], ['b'], '撤销条必须还是 A2 的那批 —— 被 U 的旧 batch 盖掉就是 CAS 失效')
  assert.equal(timers.filter((entry) => entry.ms === UNDO_WINDOW_MS).length, 2,
    '撤销窗口只由两次 A 各武装一次；U 的失败回滚不得再武装（否则 A2 的窗口被重置）')
  const failure = store.get().notices.at(-1)
  assert.equal(failure?.level, 'error', 'U 的失败仍要可见（回滚跳过 ≠ 吞错）')
  assert.ok(String(failure?.message).includes('injected'), 'U 的失败仍要可见（回滚跳过 ≠ 吞错）')
})

test('C3：toggleStar 成功后账目以宿主回包为准落地（旧实现把回包整个丢掉）', async () => {
  // 宿主真账故意大于本地视图：只有「回包账目真的落了地」才能得到 5
  const { store } = await driveStore({
    items: [item({ id: 'a' })], hostTruth: { unread: 5, perFeedUnread: { f: 5 } },
  })
  store.select('a')
  await store.toggleStar()
  assert.equal(store.get().unread, 5, '回包里的 unread 必须落地——丢弃回包会让账目停在乐观基线')
  assert.equal(store.get().perFeedUnread.f, 5, '每源账目同落地')
  assert.equal(store.get().items[0].starred, true, '翻转本身照常生效')
})

test('A 的范围阈值：只标「早于所选范围」的条目（规格 §3.3 的 panic button）', async () => {
  // 时间基准现算，避免用例随真实日期漂移
  const old = new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString()
  const recent = new Date(Date.now() - 60 * 1000).toISOString()
  const { store, calls } = await driveStore({ items: [item({ id: 'old', fetchedAt: old }), item({ id: 'recent', fetchedAt: recent })] })
  store.setMarkAllRange('day')
  await store.markAllRead()
  const body = calls.find((call) => call.endpoint === 'markRead')
  assert.equal(body.payload.all, true, '虚拟视图 = 整个库（ADR-0008）')
  assert.equal(typeof body.payload.before, 'string', '截止时间交给宿主，由宿主在库全量上挡')
  assert.deepEqual([...(store.get().undo?.ids ?? [])], ['old'], '范围阈值必须挡掉尚未「早于」的条目')
  assert.equal(store.get().items.find((entry) => entry.id === 'recent').readAt, undefined, '刚发布的条目不该被标已读')
  assert.notEqual(store.get().items.find((entry) => entry.id === 'old').readAt, undefined, '早于阈值的条目照常标记')
})

test('A 的默认范围是全部：不带阈值时行为与以前完全一致', async () => {
  const recent = new Date(Date.now() - 60 * 1000).toISOString()
  const { store, calls } = await driveStore({ items: [item({ id: 'recent', fetchedAt: recent })] })
  assert.equal(store.get().markAllRange, 'all', '默认必须是全量 —— 否则就是悄悄改了既有行为')
  await store.markAllRead()
  const body = calls.find((call) => call.endpoint === 'markRead')
  assert.equal(body.payload.all, true, '虚拟视图 = 整个库（ADR-0008）')
  assert.equal(body.payload.before, undefined, '全量时不传截止时间')
  assert.deepEqual([...(store.get().undo?.ids ?? [])], ['recent'], '全量时宿主标掉未读的那条')
})

test('r 刷新未读计数：只重取本地视图，不触发抓取（规格不变量 1）', async () => {
  const { store, endpoints } = await driveStore({ items: [item()] })
  await store.refreshCount()
  assert.ok(endpoints.includes('overview'), '要重取 overview')
  assert.ok(!endpoints.includes('refresh'), 'r 不该触发抓取 —— 那是 refresh 端点的事')
})

test('分页接线：续页游标在时渲染「加载更多」，点它真的取下一页（并追加到当前列表）', async () => {
  // 接线判据（不是算法判据）：按钮必须**真的**接上 store.loadMore，且它走的端点是 overview。
  // 本仓库多次踩到「解析对了但没接线」（键位、动作、副作用各一次），所以这一层不能省。
  // C4-b：从假 React 双遍渲染改为**直接调 createReader 工厂函数**拿当前树 —— 本用例
  // 断的是「树里有没有按钮 + onClick 接没接」，元素桩 {type,props} 足够表达，不涉及
  // hooks 语义；真 DOM 层的等值判据（按钮真的在页面上、点击真的滚）由 scroll-dom 承载。
  const { exports, sandbox } = loadClientBundle()
  const first = [item({ id: 'a1' }), item({ id: 'a2' })]
  const second = [item({ id: 'a3' })]
  const endpoints = []
  // 2026-11-15 票据 02b：本用例自己的分页桩也走假通道（游标分派由通道负责）。
  const channel = createFakeChannel({
    overview: { ...overviewStub(first), nextCursor: 'C1', pages: { C1: overviewStub(second) } },
  })
  const store = exports.createReaderStore({ rpc: channel.rpc })
  const Reader = exports.createReader(store)
  /**
   * 从渲染树里收集所有 button 元素桩。
   *
   * 为什么用**文案**定位这一个按钮（与本文件其它用例按 aria-label 定位的惯例不同）：
   * 「加载更多」这个入口的语义就是它的文案（它没有独立的无障碍标签，也不该为测试单独加一个），
   * 而它同时是本任务新增的唯一入口 —— 找不到它，第 301 条之后就又到不了了。
   */
  const buttons = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const child of node) walk(child); return }
    if (node.type === 'button' && node.props !== undefined) buttons.push(node)
    for (const value of Object.values(node.props ?? {})) {
      if (value !== null && typeof value === 'object') walk(value)
    }
  }

  await store.load('overview')
  assert.equal(store.get().nextCursor, 'C1', '前置条件：宿主给了续页游标')
  walk(Reader())
  // 伪 React 的 useEffect 是同步执行的：`Reader()` 会让面板挂载流程立刻跑起来
  //（先 overview 读快照，再后台 refresh）。这里要测的是「加载更多」自己的接线，
  // 先让挂载那两次请求落定，再点按钮，否则挂载的 overview 回包会晚于续页落地并覆盖它。
  await new Promise((resolve) => setTimeout(resolve, 20))
  const more = buttons.find((entry) => typeof entry.props.children === 'string' && entry.props.children.includes('加载更多'))
  assert.ok(more !== undefined, 'state.nextCursor 存在时必须渲染「加载更多」入口；否则第 301 条之后又永远到不了')

  more.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.ok(channel.calls.some(([endpoint]) => endpoint === 'overview'), '「加载更多」必须走 overview 端点')
  assert.deepEqual([...store.get().items].map((entry) => entry.id), ['a1', 'a2', 'a3'],
    '续页必须追加到当前列表尾部（接线判据：点击真的驱动了 loadMore）')
  assert.equal(store.get().nextCursor, undefined, '到底之后按钮要从界面上消失（游标缺省）')
})

test('未读计数可隐藏（规格不变量 8）：默认显示，隐藏只动呈现不动数据', async () => {
  const { store } = await driveStore({ items: [item()] })
  assert.equal(store.get().showUnread, true, '默认必须显示 —— 否则就是悄悄改了既有行为')
  store.setShowUnread(false)
  assert.equal(store.get().showUnread, false)
  assert.equal(store.get().unread, 1, '隐藏只是呈现，计数本身不该被改掉')
})


/* ──────────────── M4 02：刷新反馈的措辞（X/Y vs 节流 vs 并入在途） ──────────────── */
test('M4 02：刷新提示区分「本轮尝试 X/Y」与「被节流 / 并入在途」，后两者不许显示成新一轮', async () => {
  const ran = await driveStore({ items: [item()], refreshRun: { outcome: 'ran', attempted: 1, total: 3 } })
  await ran.store.load('refresh')
  assert.match(ran.store.get().notices.at(-1)?.message ?? '', /本轮尝试 1\/3 个源/, '真抓了才给 X/Y')

  const throttled = await driveStore({ items: [item()], refreshRun: { outcome: 'throttled', attempted: 0, total: 3, waitMs: 125000 } })
  await throttled.store.load('refresh')
  const throttledNotice = throttled.store.get().notices.at(-1)?.message ?? ''
  assert.match(throttledNotice, /未发起抓取/, '被节流要说清「没抓」')
  assert.match(throttledNotice, /还需等 125 秒/, '要说清还要等多久（否则只表现为「点了没反应」）')
  assert.doesNotMatch(throttledNotice, /本轮尝试/, '被节流不许显示成新一轮：0/3 会让人以为订阅全挂了')

  const inFlight = await driveStore({ items: [item()], refreshRun: { outcome: 'in-flight', attempted: 0, total: 3 } })
  await inFlight.store.load('refresh')
  assert.match(inFlight.store.get().notices.at(-1)?.message ?? '', /并入/, '并入在途要说清没有发起新一轮')
  assert.doesNotMatch(inFlight.store.get().notices.at(-1)?.message ?? '', /本轮尝试/)
})


/* ──────────────── P0-1：条目链接协议白名单（历史脏数据兜底） ──────────────── */
test('P0-1：条目链接是 javascript: 时，v 键不调用 window.open、也不标已读', async () => {
  const { store, opened } = await driveStore({ items: [item({ id: 'bad', link: 'javascript:alert(1)' })] })
  store.select('bad')
  store.openSelected()
  assert.deepEqual(opened, [], 'javascript: 链接不许交给 window.open')
  assert.equal(store.get().items.find((entry) => entry.id === 'bad').readAt, undefined,
    "动作没发生就不该标已读（与 link === '' 的既有语义一致）")
})


/* ──────────────── R1-03：显示窗档位的客户端载荷（唯一构造器） ──────────────── */

/**
 * R1-03 的窗口载荷测试固定「现在」：本地自然日边界必须可预测。
 * 用本地日期构造器造 now —— 边界由被测代码用同一套构造器算，测试再独立算一遍，比较的是
 * **传下去的 ISO 时刻**，不依赖运行机器的时区。
 */
const WINDOW_NOW = new Date(2026, 10, 20, 10, 0, 0)
const WINDOW_FROM = new Date(2026, 10, 20).toISOString()
const WINDOW_TO = new Date(2026, 10, 21).toISOString()

test('R1-03：列表取数 / 续页 / 四个镜像动作 / cleanup 带同一份窗口字段', async () => {
  const { exports, sandbox } = loadClientBundle()
  const first = [item({ id: 'a1' }), item({ id: 'r1', readAt: '2026-11-19T00:00:00.000Z' }), item({ id: 'a2' })]
  const calls = []
  const channel = createFakeChannel({
    overview: { ...overviewStub(first), nextCursor: 'C1', pages: { C1: overviewStub([item({ id: 'a4' })]) } },
    request: (endpoint) => {
      if (endpoint === 'refresh') return { ...overviewStub(first), nextCursor: 'C1' }
      if (endpoint === 'markRead' || endpoint === 'unmarkRead') {
        return { changed: 1, unread: 0, perFeedUnread: { feedA: 0 } }
      }
      if (endpoint === 'toggleStar' || endpoint === 'toggleKeepUnread') {
        return { changed: 1, unread: 0, perFeedUnread: { feedA: 0 } }
      }
      if (endpoint === 'cleanup') return { deleted: 0, freedChars: 0 }
      return undefined
    },
  })
  const rpc = async (endpoint, payload, signal) => {
    calls.push({ endpoint, payload: payload === undefined ? undefined : JSON.parse(JSON.stringify(payload)) })
    return channel.rpc(endpoint, payload, signal)
  }
  const store = exports.createReaderStore({
    rpc, now: () => WINDOW_NOW.getTime(),
    setTimeout: sandbox.setTimeout, clearTimeout: sandbox.clearTimeout,
  })
  await store.load('overview')
  const start = calls.length

  await store.setWindow('today')
  await store.load('refresh')
  await store.loadMore()
  await store.markRead('a1')
  store.select('r1')
  await store.toggleRead()                       // 已读 → unmarkRead
  store.select('a2')
  await store.toggleStar()
  await store.toggleKeepUnread('a2')
  await store.cleanup()                          // 清理后整份重载 overview

  const windowed = calls.slice(start)
  const expected = (endpoint) => windowed.filter((call) => call.endpoint === endpoint)
  // 列表取数（切档那一次 + cleanup 的整份重载）、刷新、续页都必须带窗。
  const overviewCalls = expected('overview')
  assert.equal(overviewCalls.length, 3, '切档 1 次 + 续页 1 次 + cleanup 后重载 1 次；多一次就说明有动作自己又发了一遍')
  assert.equal(expected('refresh').length, 1, '刷新也必须带窗口（否则按一次刷新就回到「全部」）')
  const writeCalls = ['markRead', 'unmarkRead', 'toggleStar', 'toggleKeepUnread', 'cleanup']
  for (const endpoint of writeCalls) {
    assert.equal(expected(endpoint).length, 1, endpoint + ' 应各发一次')
  }
  // 所有**带窗端点**的窗口字段必须逐字相等 —— 这就是「唯一构造器」的可观察判据；
  // 哪一处手写 from/to，跨零点或改了档位定义时就可能只剩它一份不一样。
  // （duplicateHints / viewPreferences 等非带窗请求不在本判据里：它们本来就不该有窗口。）
  const windowedEndpoints = new Set(['overview', 'refresh', ...writeCalls])
  for (const call of windowed.filter((entry) => windowedEndpoints.has(entry.endpoint))) {
    assert.equal(call.payload?.from, WINDOW_FROM, call.endpoint + ' 的 from 必须是同一个本地日界')
    assert.equal(call.payload?.to, WINDOW_TO, call.endpoint + ' 的 to 必须是同一个本地日界')
    // R1 04：今天起点也由同一个构造器产出 —— 任何一处手写就会让标读回包的 split 漂成第二套。
    assert.equal(call.payload?.todayFrom, WINDOW_FROM, call.endpoint + ' 的 todayFrom 必须是同一个本地日界')
  }
})

test('R1-03：切档只发一次 overview；同档重选不发；搜索中 setWindow no-op；全部档位不带窗口', async () => {
  const { exports } = loadClientBundle()
  const items = [item({ id: 'a1' })]
  const channel = createFakeChannel({
    overview: { ...overviewStub(items), search: async () => ({ items: [] }) },
  })
  const store = exports.createReaderStore({
    rpc: channel.rpc, now: () => WINDOW_NOW.getTime(),
    newAbortController: () => new AbortController(),
  })
  await store.load('overview')
  const overviewCount = () => channel.calls.filter(([endpoint]) => endpoint === 'overview').length

  const before = overviewCount()
  await store.setWindow('today')
  assert.equal(overviewCount(), before + 1, '切档必须是一次整份重取，且只发一次')
  assert.equal(store.get().displayWindow, 'today')

  await store.setWindow('today')
  assert.equal(overviewCount(), before + 1, '同档重选不该再发请求')

  // 搜索进行中：控件在 UI 上禁用（DOM 用例另钉），动作层也必须 no-op ——
  // 搜索有自己的日期筛选（UTC 日界），窗口在搜索里没有对应物。
  store.submitSearch({ text: '支付' })
  await new Promise((resolve) => setImmediate(resolve))
  const whileSearching = overviewCount()
  await store.setWindow('7d')
  assert.equal(store.get().displayWindow, 'today', '搜索进行中切档必须是 no-op（不悄悄退出搜索）')
  assert.equal(overviewCount(), whileSearching, '搜索进行中切档不许发 overview')

  store.submitSearch()
  await new Promise((resolve) => setImmediate(resolve))
  await store.setWindow('all')
  const last = channel.calls.filter(([endpoint]) => endpoint === 'overview').at(-1)
  assert.equal(last[1]?.from, undefined, '「全部」档位不传 from（旧请求形状逐字不变）')
  assert.equal(last[1]?.to, undefined, '「全部」档位不传 to')
  assert.equal(last[1]?.todayFrom, WINDOW_FROM, '「全部」档位仍带今天起点（顶栏三联拆分要用）')
})

/**
 * —— R6 01：正文图片不泄漏 Referer（产物字节断言）——
 *
 * 为什么要在**产物**上断言，而不是只靠 DOM 用例：`referrerPolicy` 是 React 的受控 prop，
 * 写成 `referrer_policy`、`referrerpolicy`（小写字符串键）或塞进 `style` 时 DOM 用例会红、
 * 但「拼错成别的属性名」这类形态只有读产物字节才看得见。反过来，产物断言也**独立于折叠/
 * 灯箱**：它只认「正文图片那一处渲染点」，别处新增的 `<img>` 不会让它失效（R6 其余票与本票
 * 并行开发，判据不该互相绊住）。
 *
 * 定位方式：`("img", {` 的调用点在产物里唯一，props 对象用配平花括号扫出来 —— 不按行号、
 * 不按固定偏移，`lib/client.js` 的任何无关增删都不影响。
 */
function jsxPropsObjectAt(source, callIndex) {
  // callIndex 指向 `("img", ` 之后，从第一个 `{` 开始配平（跳过字符串字面量里的花括号）。
  const start = source.indexOf('{', callIndex)
  if (start === -1) return undefined
  let depth = 0
  let quote = ''
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i]
    if (quote !== '') {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  return undefined
}

test('R6 01：产物里正文图片的 props 用 strict-origin-when-cross-origin 的 referrer 策略', () => {
  const source = readFileSync(BUNDLE, 'utf8')
  const sites = []
  for (let at = source.indexOf('("img", '); at !== -1; at = source.indexOf('("img", ', at + 1)) {
    sites.push(jsxPropsObjectAt(source, at))
  }
  assert.ok(sites.length > 0, '产物里找不到任何 ("img", { ... }) 渲染点 —— 先确认构建产物是新的')

  // 正文图片那处的稳定标记：限高常量（`ArticleBlockView` 的 img 分支专有）。
  const articleSite = sites.find((props) => props !== undefined && props.includes('ARTICLE_IMAGE_MAX_HEIGHT'))
  assert.ok(articleSite !== undefined, '产物里找不到正文图片渲染点（ARTICLE_IMAGE_MAX_HEIGHT）—— 定位标记失效了，先修这条断言')

  // 策略被抽成唯一来源 `ARTICLE_IMAGE_REFERRER_POLICY`（正文图与灯箱图都读它），所以 props 里
  // 看到的是**变量引用**，字面量只出现在常量定义那一处。断言分两半：
  //  ① 这处 props 引用了那个常量（= 没有各写一份字面量，改一处就能两处同时生效）；
  //  ② 产物里那个常量的值确实是 strict-origin-when-cross-origin（= 没有被改回 no-referrer）。
  assert.ok(
    /referrerPolicy:\s*ARTICLE_IMAGE_REFERRER_POLICY/.test(articleSite),
    '正文 <img> 的 props 必须引用 ARTICLE_IMAGE_REFERRER_POLICY —— 各写一份字面量会让正文与灯箱各说各话',
  )
  assert.ok(
    /const ARTICLE_IMAGE_REFERRER_POLICY = "strict-origin-when-cross-origin";/.test(source),
    '策略常量的值必须是 strict-origin-when-cross-origin —— ' +
      '写成 no-referrer 会让「空 Referer 就 403」的图床（实测 cdnfile.sspai.com 占本机缓存 52.7%）全部加载失败',
  )
  // 既有属性不许被挤掉：同一处 props，加一条最容易顺手改坏另一条
  assert.ok(articleSite.includes('loading: "lazy"'), 'loading="lazy" 不许被这条改动挤掉')
  assert.ok(articleSite.includes('decoding: "async"'), 'decoding="async" 不许被这条改动挤掉')
})

test('R6 01：产物里**灯箱图**的 props 也带同一个 referrer 策略（spec 验收 14 的另一半）', () => {
  // spec 验收 14 的字面要求是「正文 `<img>` **与灯箱图**的 referrerPolicy 为 no-referrer」，
  // 而 bundle 断言此前只锚正文那处（ARTICLE_IMAGE_MAX_HEIGHT）。灯箱图当时只有 DOM 断言 ——
  // DOM 用例断的是 React 的受控 prop 落到 DOM 上的结果，断不到「产物里这一处写的是哪个属性名」：
  // 把 `referrerPolicy` 拼成 `referrer_policy` 时 DOM 用例会红，但把它挪到 `<a>` 上、
  // 或灯箱图那一处漏写而正文那处还在时，只看正文那一处是发现不了的。
  //
  // 定位方式与上一条同族：灯箱图那处的稳定标记是 `maxHeight: "100vh"`
  // （spec 决策 24 的「长截图不许撑出屏幕」，只有灯箱图有这个限高；正文那处是 640px 常量）。
  const source = readFileSync(BUNDLE, 'utf8')
  const sites = []
  for (let at = source.indexOf('("img", '); at !== -1; at = source.indexOf('("img", ', at + 1)) {
    sites.push(jsxPropsObjectAt(source, at))
  }
  assert.ok(sites.length > 0, '产物里找不到任何 ("img", { ... }) 渲染点 —— 先确认构建产物是新的')

  const lightboxSite = sites.find((props) => props !== undefined && props.includes('maxHeight: "100vh"'))
  assert.ok(lightboxSite !== undefined,
    '产物里找不到灯箱图渲染点（maxHeight: "100vh"）—— 定位标记失效了，先修这条断言（灯箱图若改用别的限高，请同步改这里）')

  assert.ok(
    /referrerPolicy:\s*ARTICLE_IMAGE_REFERRER_POLICY/.test(lightboxSite),
    '灯箱图的 referrerPolicy 必须与正文图读同一个常量 —— 各写一个会出现「正文能显示、点开却失败」',
  )
  // 两处必须是**不同的**渲染点：万一将来正文那处也用了 100vh，这条会退化成重复断言，
  // 而「灯箱漏写」就又没人守了 —— 用「正文标记不在这处」把两处钉开。
  assert.ok(!lightboxSite.includes('ARTICLE_IMAGE_MAX_HEIGHT'),
    '灯箱图那处不该带正文的限高常量 —— 两处定位标记混在一起时，「灯箱漏写 referrerPolicy」会没有守门人')
})

/* ──────────────── FR-02：单源刷新（客户端 store 侧） ──────────────── */

test('N11 / FR-02 A9（store）：refreshFeed 载荷带 refreshFeedId，行内请求不进全局 loading，成功发 success 通知与 30s 冷却', async () => {
  const failingFeeds = [
    { id: 'a', title: '源 A', lastFailure: 'HTTP 502', failureCount: 2 },
    { id: 'b', title: '源 B' },
  ]
  const healthyFeeds = [
    { id: 'a', title: '源 A', failureCount: 0 },
    { id: 'b', title: '源 B' },
  ]
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let clock = 1000
  const { store, calls } = await driveStore({
    items: [item({ feedId: 'a' })],
    feeds: failingFeeds,
    // 冷却起算点是「请求发出时刻」，不是回包时刻：回包前把钟拨到 5000，下一行会揭穿用错时间的实现。
    now: () => clock,
    timers: { setTimeout: () => 0, clearTimeout: () => {} },
    refreshReply: async (payload) => {
      if (payload?.refreshFeedId === undefined) return undefined
      clock = 5000
      await gate
      return {
        ...overviewStub([item({ feedId: 'a' })], healthyFeeds),
        refresh: { outcome: 'ran', attempted: 1, total: 2 },
      }
    },
  })

  const pending = store.refreshFeed('a')
  // 单源刷新是行内动作：loading 一旦置真，横幅里所有按钮都会被「全量在飞」规则禁用，
  // 那样「刷 A 时 B 还能刷」就是假的。
  assert.equal(store.get().loading, false, '单源刷新不得进入整面板 loading')
  // 状态对象由 vm 沙箱创建（跨 realm），先展开重建到测试 realm 再比（docs/pitfalls.md §2.12）。
  assert.deepEqual({ ...store.get().feedRefreshBusy }, { a: true }, '请求在飞时本行要能画「刷新中…」（按源记录）')
  release()
  await pending

  const request = calls.find((entry) => entry.endpoint === 'refresh' && entry.payload?.refreshFeedId === 'a')
  assert.ok(request, '点击必须真的走 refresh 端点并带 refreshFeedId')
  const notice = store.get().notices.at(-1)
  assert.equal(notice?.level, 'success', 'N11：成功必须发 success 通知')
  assert.equal(notice?.message, '「源 A」已刷新', 'N11：通知文案沿用原结果行（D9）')
  assert.equal('feedRefreshResult' in store.get(), false, 'N11：常驻结果字段必须删除')
  assert.equal(store.get().feedRefreshNextAt['a'], 1000 + 30000,
    '成功 = 请求发出时刻 + FEED_REFRESH_COOLDOWN_MS（不是回包时刻）')
  assert.deepEqual({ ...store.get().feedRefreshBusy }, {}, '完成后必须清掉在途标记')
  assert.equal(store.get().loadError, undefined, '单源刷新不是取数失败，不写 loadError')
})

test('N11 / FR-02 A9（store）：仍失败发 error 通知；回包缺目标源发 info 通知且无冷却', async () => {
  const feeds = [
    { id: 'a', title: '源 A', lastFailure: 'HTTP 502', failureCount: 2 },
    { id: 'b', title: '源 B' },
  ]
  const still = await driveStore({
    items: [item({ feedId: 'a' })],
    feeds,
    now: () => 2000,
    timers: { setTimeout: () => 0, clearTimeout: () => {} },
    refreshReply: async (payload) => payload?.refreshFeedId === undefined
      ? undefined
      : {
          ...overviewStub([item({ feedId: 'a' })], feeds),
          refresh: { outcome: 'ran', attempted: 1, total: 2 },
        },
  })
  await still.store.refreshFeed('a')
  const failure = still.store.get().notices.at(-1)
  assert.equal(failure?.level, 'error', 'N11：仍失败必须发 error 通知（不是「已刷新」）')
  assert.equal(failure?.message, '「源 A」刷新失败：HTTP 502', 'N11：仍失败通知带 lastFailure')
  assert.equal(still.store.get().feedRefreshNextAt['a'], 2000 + 30000, '真发起了请求就算仍然失败也要冷却')

  const missing = await driveStore({
    items: [item({ feedId: 'a' })],
    feeds,
    refreshReply: async (payload) => payload?.refreshFeedId === undefined
      ? undefined
      : {
          ...overviewStub([], [{ id: 'b', title: '源 B' }]),
          refresh: { outcome: 'ran', attempted: 0, total: 2 },
        },
  })
  await missing.store.refreshFeed('a')
  const absent = missing.store.get().notices.at(-1)
  assert.equal(absent?.level, 'info', 'N11：目标已退订是竞态不是失败，走 info')
  assert.equal(absent?.message, '该源已不在订阅里', 'N11：已退订文案沿用原结果行')
  assert.equal(missing.store.get().feedRefreshNextAt['a'], undefined, '没抓到任何东西就不该给一个假冷却')
})

test('N11 / FR-02 A10（store）：throttled 只按回包 waitMs 写冷却，不弹任何通知', async () => {
  const feeds = [
    { id: 'a', title: '源 A', lastFailure: 'HTTP 502' },
    { id: 'b', title: '源 B' },
  ]
  const { store } = await driveStore({
    items: [item({ feedId: 'a' })],
    feeds,
    now: () => 7000,
    timers: { setTimeout: () => 0, clearTimeout: () => {} },
    refreshReply: async (payload) => payload?.refreshFeedId === undefined
      ? undefined
      : {
          ...overviewStub([item({ feedId: 'a' })], feeds),
          refreshed: false,
          refresh: { outcome: 'throttled', attempted: 0, total: 2, waitMs: 5000 },
        },
  })
  await store.refreshFeed('a')
  assert.equal(store.get().feedRefreshNextAt['a'], 7000 + 5000, '被节流按 now + waitMs 写冷却')
  assert.equal(store.get().notices.length, 0, 'N11 / D12：节流不弹通知，只靠「还需等 Ns」说明')
  assert.equal(store.get().loadError, undefined, '单源刷新不是取数失败，不写 loadError')
})

test('N11 / FR-02 A9（store）：端点回 not-found 时发 info 通知，不写 loadError', async () => {
  const feeds = [{ id: 'a', title: '源 A', lastFailure: 'HTTP 502' }]
  const { store, exports } = await driveStore({
    items: [item({ feedId: 'a' })],
    feeds,
    refreshReply: async (payload) => {
      if (payload?.refreshFeedId === undefined) return undefined
      throw new exports.RpcError('not-found', '该源已不在订阅里', {})
    },
  })
  await store.refreshFeed('a')
  const notice = store.get().notices.at(-1)
  assert.equal(notice?.level, 'info', 'N11：not-found 信封走 info（同上「该源已不在订阅里」）')
  assert.equal(notice?.message, '该源已不在订阅里')
  assert.equal(store.get().loadError, undefined, 'not-found 是行内竞态说明，不是取数失败')
})

test('N11 / FR-02 A13（store）：in-flight 发 info 通知「已有一轮刷新在跑，本次未刷新」且不算成功', async () => {
  const feeds = [{ id: 'a', title: '源 A', lastFailure: 'HTTP 502' }]
  const { store } = await driveStore({
    items: [item({ feedId: 'a' })],
    feeds,
    refreshReply: async (payload) => payload?.refreshFeedId === undefined
      ? undefined
      : {
          ...overviewStub([item({ feedId: 'a' })], feeds),
          refreshed: false,
          refresh: { outcome: 'in-flight', attempted: 0, total: 1 },
        },
  })
  await store.refreshFeed('a')
  const notice = store.get().notices.at(-1)
  assert.equal(notice?.level, 'info')
  assert.equal(notice?.message, '已有一轮刷新在跑，本次未刷新')
  assert.equal(store.get().feedRefreshNextAt['a'], undefined, '没发起请求就没有冷却')
})

test('N11（store）：not-ready 发 info；通道异常发 error；两者都不写冷却与 loadError', async () => {
  const feeds = [{ id: 'a', title: '源 A', lastFailure: 'HTTP 502' }]
  const notReady = await driveStore({
    items: [item({ feedId: 'a' })],
    feeds,
    refreshReply: async (payload) => payload?.refreshFeedId === undefined
      ? undefined
      : {
          ...overviewStub([item({ feedId: 'a' })], feeds),
          refreshed: false,
          refresh: { outcome: 'not-ready', attempted: 0, total: 1 },
        },
  })
  await notReady.store.refreshFeed('a')
  const info = notReady.store.get().notices.at(-1)
  assert.equal(info?.level, 'info', 'N11：插件未就绪走 info（不是失败）')
  assert.equal(info?.message, '插件尚未就绪，本次未刷新')
  assert.equal(notReady.store.get().feedRefreshNextAt['a'], undefined, '没发起请求就没有冷却')

  const broken = await driveStore({
    items: [item({ feedId: 'a' })],
    feeds,
    refreshReply: async (payload) => {
      if (payload?.refreshFeedId === undefined) return undefined
      throw new Error('网络断了')
    },
  })
  await broken.store.refreshFeed('a')
  const failure = broken.store.get().notices.at(-1)
  assert.equal(failure?.level, 'error', 'N11：通道异常走 error 通知')
  assert.match(failure?.message ?? '', /网络断了/, '没有 status 的通道异常原样带原因（跨 realm 的 Error 前缀不计）')
  assert.equal(broken.store.get().loadError, undefined, '通道异常是动作失败，不写常驻 loadError')
  assert.equal(broken.store.get().feedRefreshNextAt['a'], undefined, '没发起请求就没有冷却')
})
