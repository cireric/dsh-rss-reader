/**
 * R16 03：有界返回栈的纯函数判据（ADR-0013 / spec §4.2）。
 *
 * 为什么纯函数层单独有测试：压栈的边界（最多 5 层、超出丢最早的一层）与弹栈的空栈兜底
 * 是**数据规则**，不是界面细节。它们住在 `src/client/return-stack.ts`，store 只调用不重写 ——
 * 把边界写在 store 的 set 里会让「5 层」出现第二份实现。
 *
 * 依赖：client 半只出单文件 `lib/client.js`（tsdown codeSplitting: false），.mjs 无法直接
 * import client 目录下的模块 ⇒ index.tsx 有一行仅供测试的 re-export（与 routeKey 同一条套路）。
 * 与 tests/keyboard-routing.test.mjs 一样需要 jsdom 来承接 bundle 顶层的 window 访问；
 * 解析不到就跳过 —— 那是环境能力，不是本仓库的缺陷。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const require_ = createRequire(join(ROOT, 'package.json'))

function checkoutRoot() {
  const home = process.env['HOME'] ?? ''
  const candidates = [
    process.env['DSH_CHECKOUT'],
    join(home, 'dsh-harness'), join(home, 'dsh'),
    join(home, '.dsh', 'dsh-harness'), join(home, 'deepseek-harness'),
  ]
  return candidates.find((candidate) => candidate !== undefined && existsSync(join(candidate, 'node_modules', '.pnpm')))
}

function loadJsdom() {
  const checkout = checkoutRoot()
  if (checkout === undefined) return undefined
  try {
    return require_(require_.resolve('jsdom', { paths: [checkout] })).JSDOM
  } catch (error) {
    console.warn('[return-stack] jsdom 解析失败，跳过本组：', error instanceof Error ? error.message : error)
    return undefined
  }
}

const JSDOM = loadJsdom()

/** 把 jsdom 的窗口铺到 globalThis —— bundle 顶层就在摸 window/document（与 keyboard-routing 同款）。 */
function installGlobals(win) {
  globalThis.window = win
  globalThis.document = win.document
  globalThis.HTMLElement = win.HTMLElement
  globalThis.Element = win.Element
  globalThis.Node = win.Node
  globalThis.KeyboardEvent = win.KeyboardEvent
}

/** 从 bundle 取 return-stack 的导出面。取不到必须硬失败：那是 build:client 没跑或 re-export 被删。 */
function loadReturnStack() {
  const bundlePath = new URL('../lib/client.js', import.meta.url)
  if (!existsSync(bundlePath)) return undefined
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { pretendToBeVisual: true })
  installGlobals(dom.window)
  let captured = null
  dom.window.__ModuleLoader__ = { load: (entry) => { captured = entry } }
  vm.runInThisContext(readFileSync(bundlePath, 'utf8'), { filename: 'client.js' })
  assert.ok(captured !== null, 'bundle 没有调用 window.__ModuleLoader__.load')
  const reactStub = new Proxy({}, { get: () => () => null })
  const requireFn = (specifier) => {
    if (specifier === 'react' || specifier === 'react/jsx-runtime' || specifier === 'react-dom/client') return reactStub
    if (specifier === 'cordis') return {}
    if (specifier.startsWith('@deepseek-ai/')) return {}
    throw new Error('未预期的外部依赖：' + specifier)
  }
  const exportsObj = captured.factory(requireFn)
  return {
    pushReturn: exportsObj.pushReturn,
    popReturn: exportsObj.popReturn,
    backLabelOf: exportsObj.backLabelOf,
    limit: exportsObj.RETURN_STACK_LIMIT,
    createReaderStore: exportsObj.createReaderStore,
  }
}

const STACK_API = JSDOM === undefined ? undefined : loadReturnStack()
const skip = STACK_API === undefined

if (STACK_API !== undefined) {
  if (typeof STACK_API.pushReturn !== 'function' || typeof STACK_API.popReturn !== 'function') {
    throw new Error('[return-stack] bundle 里没有 pushReturn / popReturn 导出：请跑 npm run build:client；' +
      '若导出真的被删了，这组判据该红 —— 不许静默跳过（docs/pitfalls.md §2.7）')
  }
}

test('return-stack：压栈 / 弹栈回到进入前的视图', { skip }, () => {
  const pushed = STACK_API.pushReturn([], 'list')
  assert.deepEqual(pushed, ['list'], '从列表进入管理页：把列表压栈')
  const second = STACK_API.pushReturn(pushed, 'article')
  assert.deepEqual(second, ['list', 'article'], '压栈只追加，不改写已有历史')
  const first = STACK_API.popReturn(second)
  assert.deepEqual(first.stack, ['list'], '弹栈把栈顶交还给调用方并从栈里移除')
  assert.equal(first.view, 'article', '先回到最后进入的那个视图')
  const last = STACK_API.popReturn(first.stack)
  assert.equal(last.view, 'list')
  assert.deepEqual(last.stack, [], '弹空之后不再留残余')
})

test('return-stack：空栈兜底回列表，且不把 list 压回栈里', { skip }, () => {
  const outcome = STACK_API.popReturn([])
  assert.equal(outcome.view, 'list', '空栈的返回目标是列表（既有兜底）')
  assert.deepEqual(outcome.stack, [], '兜底不许制造一个新条目 —— 否则会留下不可达的旧历史')
})

test('return-stack：最多 5 层，超出丢最早的一层', { skip }, () => {
  assert.equal(STACK_API.limit, 5, '上限是 5（spec §4.2 / ADR-0013）')
  let stack = []
  for (const view of ['list', 'article', 'feeds', 'settings', 'sourcePack', 'list']) {
    stack = STACK_API.pushReturn(stack, view)
  }
  assert.equal(stack.length, 5, '第 6 次压栈后仍是 5 层')
  assert.deepEqual(stack, ['article', 'feeds', 'settings', 'sourcePack', 'list'], '丢的是最早的那一层（list），不是新压进来的')
})

test('return-stack：重复压同一视图按历史保留，不去重', { skip }, () => {
  // 「再按同一入口 = 弹栈」由 store 的 enterManagementView 负责；纯函数只记录历史。
  // 若这里去重，article → feeds → article 这类回环会少一层，返回次数与用户按过的入口对不上。
  const twice = STACK_API.pushReturn(STACK_API.pushReturn([], 'article'), 'article')
  assert.deepEqual(twice, ['article', 'article'], '同一视图压两次就是两层历史')
  const first = STACK_API.popReturn(twice)
  const second = STACK_API.popReturn(first.stack)
  assert.equal(first.view, 'article')
  assert.equal(second.view, 'article')
})

test('return-stack：按钮文案按弹栈目标生成，永不出现「返回探索」', { skip }, () => {
  assert.equal(STACK_API.backLabelOf([]), '← 返回列表（Esc）', '空栈 = 返回列表')
  assert.equal(STACK_API.backLabelOf(['article']), '← 返回正文（Esc）')
  assert.equal(STACK_API.backLabelOf(['list', 'feeds']), '← 返回订阅（Esc）')
  assert.equal(STACK_API.backLabelOf(['article', 'settings']), '← 返回设置（Esc）')
  assert.equal(STACK_API.backLabelOf(['feeds', 'sourcePack']), '← 返回精选源（Esc）')
  assert.equal(STACK_API.backLabelOf(['list']), '← 返回列表（Esc）')
  for (const stack of [[], ['list'], ['article'], ['feeds'], ['settings'], ['sourcePack']]) {
    assert.equal(/探索/.test(STACK_API.backLabelOf(stack)), false, '探索永不入栈，文案里也不许出现「返回探索」')
  }
})


/* ==================== store 接线：三个压栈入口必须走同一条规则 ==================== */

/**
 * 只桩「进入页面会顺手取一次」的端点：返回栈判定不该依赖这些回包的内容，
 * 但动作尾巴上的取数会把未桩端点变成 console 噪声 / 未处理拒绝。回包守宿主契约形状
 * （docs/pitfalls.md 二、2.5），不是为了让客户端「容错」。
 */
function rpcStub(endpoint) {
  if (endpoint === 'settings') return Promise.resolve({ settings: {} })
  if (endpoint === 'rsshubSettings') return Promise.resolve({ rsshub: { instances: [], hiddenNamespaces: [], hideNsfw: true } })
  if (endpoint === 'sourcePack') return Promise.resolve({ sourcePack: { entries: [], seed: { collectedAt: '', count: 0 }, warning: undefined } })
  if (endpoint === 'exploreCatalog') return Promise.resolve({ items: [], categories: [], matched: 0, nextCursor: undefined })
  return Promise.resolve({})
}

function newStore() {
  const { createReaderStore } = STACK_API
  return createReaderStore({
    rpc: rpcStub,
    now: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    log: () => {},
  })
}

test('return-stack 接线：列表 → 订阅 → 再按入口 = 回列表', { skip }, () => {
  const store = newStore()
  assert.deepEqual(store.get().returnStack, [], '初始栈为空')
  store.toggleFeeds()
  assert.equal(store.get().view, 'feeds')
  assert.deepEqual(store.get().returnStack, ['list'], '进入订阅把来源（列表）压栈')
  store.toggleFeeds()
  assert.equal(store.get().view, 'list', '已在该视图时再按同一入口 = 弹栈')
  assert.deepEqual(store.get().returnStack, [], '弹栈后不留残余')
})

test('return-stack 接线：列表 → 订阅 → 设置 → 返回 = 订阅 → 返回 = 列表', { skip }, () => {
  const store = newStore()
  store.toggleFeeds()
  store.toggleSettings()
  assert.equal(store.get().view, 'settings')
  assert.deepEqual(store.get().returnStack, ['list', 'feeds'], '设置页的来源是订阅页，不是列表')
  store.closeSettings()
  assert.equal(store.get().view, 'feeds', '第一层返回回订阅')
  assert.deepEqual(store.get().returnStack, ['list'])
  store.closeSettings()
  assert.equal(store.get().view, 'list', '第二层返回回列表')
  assert.deepEqual(store.get().returnStack, [])
  store.closeSettings()
  assert.equal(store.get().view, 'list', '空栈兜底仍是列表（不抛、不黑洞）')
  assert.deepEqual(store.get().returnStack, [])
})

test('return-stack 接线：探索压的是来源视图，探索自身永不入栈', { skip }, () => {
  const store = newStore()
  store.toggleFeeds()
  assert.deepEqual(store.get().returnStack, ['list'], '前置：栈里有列表')
  store.openExplore()
  assert.equal(store.get().view, 'explore')
  assert.deepEqual(store.get().returnStack, ['list', 'feeds'], '进入探索压来源视图（探索自身不入栈）')

  // R16 08：RSSHub 源的返回落在订阅管理，而不是无条件回列表。
  store.closeExplore()
  assert.equal(store.get().view, 'feeds', 'RSSHub 源的返回目标是进入它的订阅管理页')
  assert.deepEqual(store.get().returnStack, ['list'])

  // 从探索进设置：explore 不入栈；设置返回落在探索的来处，不是一块空白主栏。
  store.openExplore()
  store.toggleSettings()
  assert.equal(store.get().view, 'settings')
  assert.deepEqual(store.get().returnStack, ['list', 'feeds'], '从探索进设置不把 explore 压栈')
  store.closeSettings()
  assert.equal(store.get().view, 'feeds', '返回落在探索的来处')
  assert.deepEqual(store.get().returnStack, ['list'])

  // 从探索直接回到同一个来源页（探索页按 F）：自指的一层必须被弹掉，否则返回原地不动。
  store.openExplore()
  store.toggleFeeds()
  assert.equal(store.get().view, 'feeds', '探索页按 F 回订阅管理')
  assert.deepEqual(store.get().returnStack, ['list'], '栈顶与目标相同的那一层被弹掉')

  store.closeSettings()
  assert.equal(store.get().view, 'list')
  assert.deepEqual(store.get().returnStack, [], '弹空之后不留残余')

  // 列表 → 探索 → 返回 = 列表（空栈兜底那条路径照旧）。
  store.openExplore()
  assert.deepEqual(store.get().returnStack, ['list'], '从列表进探索：来源是列表')
  store.closeExplore()
  assert.equal(store.get().view, 'list')
  assert.deepEqual(store.get().returnStack, [])
})

test('return-stack 接线：精选源也走弹栈（closeSourcePack 不再固定回列表）', { skip }, () => {
  const store = newStore()
  store.toggleFeeds()
  store.openSourcePack()
  assert.equal(store.get().view, 'sourcePack')
  assert.deepEqual(store.get().returnStack, ['list', 'feeds'])
  store.closeSourcePack()
  assert.equal(store.get().view, 'feeds', '精选源的返回目标是订阅页')
  assert.deepEqual(store.get().returnStack, ['list'])

  // 「再按同一入口」对精选源同样成立：从订阅页再开一次，然后在页内再按一次入口 = 弹栈。
  store.openSourcePack()
  assert.equal(store.get().view, 'sourcePack')
  store.openSourcePack()
  assert.equal(store.get().view, 'feeds', '页内再按精选源入口 = 弹栈')
})
