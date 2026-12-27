/**
 * R16 03 / R16 04：视图切换、有界返回栈、探索清理与正文滚动记忆的行为判据（ADR-0013 / spec §4.2）。
 *
 * #c3 起不再通过 `index.tsx` 导出内部纯函数（`pushReturn` / `popReturn` / `backLabelOf` /
 * `RETURN_STACK_LIMIT`）；全部不变量改由真实 `createReaderStore` 公共接口直接驱动验证，
 * 确保测试钉的是视图导航深模块的真实行为，而不是一份绕过 store 的旁路导出面。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { checkoutRoot } from './helpers/dsh-react.mjs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const require_ = createRequire(join(ROOT, 'package.json'))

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

/** 把 jsdom 的窗口铺到 globalThis —— bundle 顶层就在摸 window/document。 */
function installGlobals(win) {
  globalThis.window = win
  globalThis.document = win.document
  globalThis.HTMLElement = win.HTMLElement
  globalThis.Element = win.Element
  globalThis.Node = win.Node
  globalThis.KeyboardEvent = win.KeyboardEvent
}

/** 从 bundle 只取真实公开入口 `createReaderStore`。 */
function loadStoreFactory() {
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
  for (const removed of ['pushReturn', 'popReturn', 'backLabelOf', 'RETURN_STACK_LIMIT']) {
    assert.equal(removed in exportsObj, false, `${removed} 不应再作为仅测导出暴露在 bundle 入口上`)
  }
  return exportsObj.createReaderStore
}

const createReaderStore = JSDOM === undefined ? undefined : loadStoreFactory()
const skip = createReaderStore === undefined

const SAMPLE_ITEM = {
  id: 'a1',
  feedId: 'f1',
  feedTitle: '源 A',
  title: '文章一',
  link: 'https://example.com/a1',
  summary: '',
  fetchedAt: '2026-12-01T00:00:00.000Z',
  publishedAt: '2026-12-01T00:00:00.000Z',
  starred: false,
}

function rpcStub(endpoint) {
  if (endpoint === 'overview') {
    return Promise.resolve({
      items: [SAMPLE_ITEM],
      feeds: [{ id: 'f1', title: '源 A', url: 'https://example.com/rss' }],
      folders: [],
      tags: [],
      unread: 1,
      perFeedUnread: { f1: 1 },
    })
  }
  if (endpoint === 'article') {
    return Promise.resolve({ title: '文章一', blocks: [{ kind: 'p', text: '正文段落' }], contentVersion: 'v1' })
  }
  if (endpoint === 'searchItems') return Promise.resolve({ items: [] })
  if (endpoint === 'settings') return Promise.resolve({ settings: {} })
  if (endpoint === 'rsshubSettings') return Promise.resolve({ rsshub: { instances: [], hiddenNamespaces: [], hideNsfw: true } })
  if (endpoint === 'sourcePack') return Promise.resolve({ sourcePack: { entries: [], seed: { collectedAt: '', count: 0 }, warning: undefined } })
  if (endpoint === 'exploreCatalog') return Promise.resolve({ items: [], categories: [], matched: 0, nextCursor: undefined })
  if (endpoint === 'viewPreferences') return Promise.resolve({ preferences: undefined })
  if (endpoint === 'duplicateHints') return Promise.resolve({ hints: [] })
  if (endpoint === 'markRead') return Promise.resolve({ unread: 0, perFeedUnread: { f1: 0 } })
  return Promise.resolve({})
}

function newStore() {
  return createReaderStore({
    rpc: rpcStub,
    now: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    log: () => {},
  })
}

async function openSampleArticle(store) {
  await store.load('overview')
  await store.openArticle('a1')
  assert.equal(store.get().view, 'article')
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

test('return-stack 接线：空栈兜底回列表，且不把 list 压回栈里', { skip }, () => {
  const store = newStore()
  store.goBack()
  assert.equal(store.get().view, 'list', '空栈返回目标是列表')
  assert.deepEqual(store.get().returnStack, [], '兜底不制造新条目')
})

test('return-stack 接线：最多 5 层，超出丢最早一层且保留重复历史', { skip }, async () => {
  const store = newStore()
  await openSampleArticle(store)
  // 连续 6 次压栈：article → feeds → settings → feeds → sourcePack → settings → feeds
  store.toggleFeeds()        // stack: [article]
  store.toggleSettings()     // stack: [article, feeds]
  store.toggleFeeds()        // stack: [article, feeds, settings]
  store.openSourcePack()     // stack: [article, feeds, settings, feeds]
  store.toggleSettings()     // stack: [article, feeds, settings, feeds, sourcePack]
  store.toggleFeeds()        // 第 6 次：丢掉最早的 article
  assert.equal(store.get().view, 'feeds')
  assert.equal(store.get().returnStack.length, 5, '第 6 次压栈后仍是 5 层')
  assert.deepEqual(
    store.get().returnStack,
    ['feeds', 'settings', 'feeds', 'sourcePack', 'settings'],
    '丢最早一层（article），且保留重复出现的 feeds',
  )

  const popped = []
  for (let i = 0; i < 6; i++) {
    store.goBack()
    popped.push(store.get().view)
  }
  assert.deepEqual(
    popped,
    ['settings', 'sourcePack', 'feeds', 'settings', 'feeds', 'list'],
    '按栈顶逆序弹回，最后空栈兜底回 list',
  )
  assert.deepEqual(store.get().returnStack, [], '弹空后不留残余')
})

test('return-stack 接线：backLabel 按弹栈目标生成，永不出现「返回探索」', { skip }, async () => {
  const store = newStore()
  assert.equal(store.backLabel(), '← 返回列表（Esc）', '空栈 = 返回列表')

  await openSampleArticle(store)
  store.toggleFeeds()
  assert.equal(store.backLabel(), '← 返回正文（Esc）')

  store.toggleSettings()
  assert.equal(store.backLabel(), '← 返回订阅（Esc）')

  store.openSourcePack()
  assert.equal(store.backLabel(), '← 返回设置（Esc）')

  store.toggleFeeds()
  assert.equal(store.backLabel(), '← 返回精选源（Esc）')

  // 从精选源进探索：栈顶仍是精选源；从订阅进探索：栈顶是订阅。文案里永不出现「探索」。
  store.openExplore()
  assert.equal(store.backLabel(), '← 返回订阅（Esc）')
  assert.equal(/探索/.test(store.backLabel()), false, '探索永不入栈，文案里也不许出现「返回探索」')

  store.goBack()
  assert.equal(store.get().view, 'feeds')
  store.setFilter('all')
  assert.equal(store.backLabel(), '← 返回列表（Esc）', '清栈后回到列表兜底文案')
})

test('return-stack 接线：列表 → 订阅 → 设置 → 返回 = 订阅 → 返回 = 列表', { skip }, () => {
  const store = newStore()
  store.toggleFeeds()
  store.toggleSettings()
  assert.equal(store.get().view, 'settings')
  assert.deepEqual(store.get().returnStack, ['list', 'feeds'], '设置页的来源是订阅页，不是列表')
  store.goBack()
  assert.equal(store.get().view, 'feeds', '第一层返回回订阅')
  assert.deepEqual(store.get().returnStack, ['list'])
  store.closeSettings()
  assert.equal(store.get().view, 'list', '第二层返回回列表（兼容别名 closeSettings 同走 goBack）')
  assert.deepEqual(store.get().returnStack, [])
  store.goBack()
  assert.equal(store.get().view, 'list', '空栈兜底仍是列表（不抛、不黑洞）')
  assert.deepEqual(store.get().returnStack, [])
})

test('return-stack 接线：探索压来源视图、自身永不入栈，且所有离开路径都清空 explore', { skip }, () => {
  const store = newStore()
  store.toggleFeeds()
  assert.deepEqual(store.get().returnStack, ['list'], '前置：栈里有列表')
  store.openExplore()
  assert.equal(store.get().view, 'explore')
  assert.notEqual(store.get().explore, undefined, '进入探索应建立 explore 状态')
  assert.deepEqual(store.get().returnStack, ['list', 'feeds'], '进入探索压来源视图（探索自身不入栈）')

  // R16 08：RSSHub 源的返回落在订阅管理，并清空 explore。
  store.goBack()
  assert.equal(store.get().view, 'feeds', 'RSSHub 源的返回目标是进入它的订阅管理页')
  assert.equal(store.get().explore, undefined, 'goBack 离开探索必须清空 explore')
  assert.deepEqual(store.get().returnStack, ['list'])

  // 从探索进设置：explore 不入栈且被清空；设置返回落在探索的来处。
  store.openExplore()
  assert.notEqual(store.get().explore, undefined)
  store.toggleSettings()
  assert.equal(store.get().view, 'settings')
  assert.equal(store.get().explore, undefined, '切管理页离开探索必须清空 explore')
  assert.deepEqual(store.get().returnStack, ['list', 'feeds'], '从探索进设置不把 explore 压栈')
  store.goBack()
  assert.equal(store.get().view, 'feeds', '返回落在探索的来处')
  assert.deepEqual(store.get().returnStack, ['list'])

  // 从探索直接回到同一个来源页（探索页按 F）：自指的一层必须被弹掉且 explore 清空。
  store.openExplore()
  assert.notEqual(store.get().explore, undefined)
  store.toggleFeeds()
  assert.equal(store.get().view, 'feeds', '探索页按 F 回订阅管理')
  assert.equal(store.get().explore, undefined, '回到来源页同样清空 explore')
  assert.deepEqual(store.get().returnStack, ['list'], '栈顶与目标相同的那一层被弹掉')

  // 切过滤 / 提交搜索 / 切左栏导航离开探索：都必须清空 explore 并清返回栈。
  store.openExplore()
  assert.notEqual(store.get().explore, undefined)
  store.setFilter('unread')
  assert.equal(store.get().view, 'list')
  assert.equal(store.get().explore, undefined, 'setFilter 离开探索必须清空 explore')
  assert.deepEqual(store.get().returnStack, [])

  store.openExplore()
  assert.notEqual(store.get().explore, undefined)
  store.submitSearch({ text: '关键词' })
  assert.equal(store.get().view, 'list')
  assert.equal(store.get().explore, undefined, 'submitSearch 离开探索必须清空 explore')
  assert.deepEqual(store.get().returnStack, [])

  store.openExplore()
  assert.notEqual(store.get().explore, undefined)
  store.selectNav({ kind: 'feed', feedId: 'f1' })
  assert.equal(store.get().view, 'list')
  assert.equal(store.get().explore, undefined, 'selectNav 离开探索必须清空 explore')
  assert.deepEqual(store.get().returnStack, [])

  // 兼容别名 closeExplore 同走 goBack 并清空 explore。
  store.openExplore()
  assert.deepEqual(store.get().returnStack, ['list'], '从列表进探索：来源是列表')
  store.closeExplore()
  assert.equal(store.get().view, 'list')
  assert.equal(store.get().explore, undefined)
  assert.deepEqual(store.get().returnStack, [])
})

test('return-stack 接线：精选源也走弹栈（同视图再按与 closeSourcePack）', { skip }, () => {
  const store = newStore()
  store.toggleFeeds()
  store.openSourcePack()
  assert.equal(store.get().view, 'sourcePack')
  assert.deepEqual(store.get().returnStack, ['list', 'feeds'])
  store.closeSourcePack()
  assert.equal(store.get().view, 'feeds', '精选源的返回目标是订阅页')
  assert.deepEqual(store.get().returnStack, ['list'])

  store.openSourcePack()
  assert.equal(store.get().view, 'sourcePack')
  store.openSourcePack()
  assert.equal(store.get().view, 'feeds', '页内再按精选源入口 = 弹栈')
})

test('view-navigation 接线：closeArticle 清滚动记忆但保留 article 与栈；切作用域全部清空', { skip }, async () => {
  const store = newStore()
  await openSampleArticle(store)
  store.toggleFeeds()
  store.rememberArticleScroll('a1', 'v1', 420, 0.5)
  assert.equal(store.articleScrollFor('a1', 'v1')?.top, 420)

  // 从管理页回到正文：滚动记忆仍在。
  store.goBack()
  assert.equal(store.get().view, 'article')
  assert.equal(store.articleScrollFor('a1', 'v1')?.top, 420)

  // closeArticle：清滚动记忆，保留 article（供阅读进度卸载落盘），不碰 returnStack。
  store.toggleFeeds()
  store.goBack()
  store.closeArticle()
  assert.equal(store.get().view, 'list')
  assert.equal(store.get().article?.itemId, 'a1', 'closeArticle 保留 article 供进度落盘')
  assert.equal(store.articleScrollFor('a1', 'v1'), undefined, 'closeArticle 丢弃滚动记忆')

  // submitSearch 从正文离开：清 article、returnStack 与滚动记忆。
  await openSampleArticle(store)
  store.toggleFeeds()
  store.goBack()
  store.rememberArticleScroll('a1', 'v1', 300, 0.3)
  store.submitSearch({ text: '检索' })
  assert.equal(store.get().view, 'list')
  assert.equal(store.get().article, undefined, 'submitSearch 离开正文须清 article')
  assert.deepEqual(store.get().returnStack, [], 'submitSearch 清返回栈')
  assert.equal(store.articleScrollFor('a1', 'v1'), undefined, 'submitSearch 清滚动记忆')

  // submitSearch 从管理页离开：同样回列表、清返回栈与滚动记忆。
  const store2 = newStore()
  await openSampleArticle(store2)
  store2.toggleFeeds()
  store2.rememberArticleScroll('a1', 'v1', 200, 0.2)
  store2.submitSearch({ text: '再搜' })
  assert.equal(store2.get().view, 'list')
  assert.deepEqual(store2.get().returnStack, [], '从订阅页提交搜索须清返回栈')
  assert.equal(store2.articleScrollFor('a1', 'v1'), undefined, '从订阅页提交搜索须清滚动记忆')
})
