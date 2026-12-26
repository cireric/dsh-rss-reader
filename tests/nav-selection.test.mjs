/**
 * 导航轴（navSelection）的契约测试（2026-10 两列布局任务 2）。
 *
 * 为什么单独起一个文件而不塞进 client-bundle.test.mjs：这一层测的是**状态与动作**的语义
 * （源 x filter 叠加、切源后 selectedId 的归属），与那边测的按键接线不是一类问题；
 * 而且本文件要在实现之前就存在（TDD），单独一份才好确认它先红。
 *
 * 桩件沿用 client-bundle.test.mjs 里 driveStore 那套：加载**真实构建产物** lib/client.js，
 * 用桩 fetch 按 endpoint 回数据 —— 测的是真实 store，不是另写一份逻辑。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFakeChannel, loadClientModule } from './helpers/client-channel.mjs'
import { captureLongTimers } from './helpers/timer-capture.mjs'
import { overviewStub } from './helpers/overview-fixture.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLE = join(ROOT, 'lib', 'client.js')
// 与 client-bundle.test.mjs 的 BUNDLE_NAME 同一条理由（变异门槛的「崩了」分类器靠帧里的文件名）
const BUNDLE_NAME = 'client.js'

/** 一条最小可用的条目。默认 feedA，两个源的场景各自覆盖 feedId。 */
function item(id, overrides = {}) {
  return {
    id, feedId: 'feedA', feedTitle: '源 A', title: '标题 ' + id,
    link: 'https://example.com/' + id, readAt: undefined, starred: false,
    fetchedAt: '2026-10-06T00:00:00.000Z', ...overrides,
  }
}

/**
 * 造一份符合宿主契约的 overview。
 *
 * perFeedUnread 刻意**按宿主侧语义派生**（键域 = feeds 表，0 未读的源也留 0 值键），
 * 这样客户端「无条件使用」才是被测的真相；若这里图省事只给未读 > 0 的源发键，
 * 就测不出「键域不全」这个任务 1 专门守的点。
 */
// 宿主回包形状只在 tests/helpers/overview-fixture.mjs 一处定义（阶段 4 验收项）。
const overviewOf = (items) => overviewStub({ items })

/**
 * 加载真实 bundle 并取出它导出的 createReaderStore。
 *
 * 沙箱里必须备好 HTMLElement / setTimeout 这些全局：按键与消抖会碰到它们，
 * 缺一个的表现是「整组测试报错」而不是断言失败（client-bundle.test.mjs 顶部实测记着）。
 * fetch 是**装好沙箱后再覆盖**的：这样每个用例各拿到自己的 overview，互不串味。
 *
 * @param overview 第一页的桩回包（或 `{ first, next }`：见下）
 */
function loadExports(overview, request) {
  // 2026-11-15 阶段 4 票据 02：沙箱与假通道收进共享 helper —— 本文件不再自己写 fetch 分支。
  // request 是「非 overview 端点」的桩（R14 的恢复视图用例要喂 viewPreferences）。
  // 通知的 10s 自动消失窗口只捕获不排程（见 tests/helpers/timer-capture.mjs）。
  const longTimers = captureLongTimers()
  const { exports } = loadClientModule({ AbortController, setTimeout: longTimers.setTimeout, clearTimeout: longTimers.clearTimeout })
  const channel = createFakeChannel({ overview, request: request ?? overview.request })
  // 调用点保持原样（exports.createReaderStore()）：这里把通道注入进去。
  const create = exports.createReaderStore
  exports.createReaderStore = (overrides = {}) => create({ rpc: channel.rpc, ...overrides })
  // pageCalls 是分页断言的原料（每次 overview 回带的是哪个游标）
  exports.__pageCalls = () => channel.pageCalls
  // calls 是范围断言的原料（每次 overview 带了哪些范围字段）
  exports.__calls = () => channel.calls
  return exports
}

/** 喂一份 overview 给真实 store，返回 store 本体。 */
async function storeWith(items) {
  const exports = loadExports(overviewOf(items))
  const store = exports.createReaderStore()
  await store.load('overview')
  return store
}

/**
 * 喂一份**多页**的 overview 给真实 store。
 *
 * @param first  第一页的 items
 * @param cursor 宿主给第一页的续页游标（undefined = 只有一页）
 * @param next   带该游标时回的那一页 items；undefined 表示「已到底」（回包不带 nextCursor）
 */
async function storeWithPages(first, cursor, next) {
  const pages = { base: overviewOf(first) }
  if (cursor !== undefined) pages.base = { ...pages.base, nextCursor: cursor }
  // 续页回包刻意**不带** nextCursor：那正是「到底了」的 wire 形状（见 src/shared.ts 的 Overview）
  if (cursor !== undefined) pages[cursor] = overviewOf(next ?? [])
  const exports = loadExports({ pages })
  const store = exports.createReaderStore()
  await store.load('overview')
  // 清掉首屏那次（不带游标）调用：下面断言的是「续页回带了哪个游标」
  const pageCalls = exports.__pageCalls()
  pageCalls.length = 0
  return { store, pageCalls }
}

/** 两个源各若干条：这组用例的共同前置。 */
function twoFeeds() {
  return [
    item('a1'), item('a2'),
    item('b1', { feedId: 'feedB', feedTitle: '源 B' }),
  ]
}

/**
 * 取一组 id，并**在测试 realm 里重建数组**。
 *
 * ⚠️ 这不是多余的拷贝：store 跑在 vm 沙箱里，翻页那一步的 `[...state.items, ...overview.items]`
 * 是沙箱代码执行的 ⇒ 结果数组是**沙箱 realm** 的。assert.deepEqual 对两个 realm 的数组会说
 * 「Values have same structure but are not reference-equal」——那是夹具假象，不是被测行为
 * （docs/pitfalls.md 二、2.1 记的是同类坑：夹具的形状骗过断言）。
 */
const ids = (list) => [...list].map((entry) => entry.id)

test('选源后 visible() 只含该源条目', async () => {
  const store = await storeWith(twoFeeds())
  assert.equal(store.visible().length, 3, '前置条件：初始是聚合视图')

  store.selectNav({ kind: 'feed', feedId: 'feedB' })

  const visible = store.visible()
  assert.deepEqual(ids(visible), ['b1'], '选中 feedB 后只剩它的条目')
  assert.ok(visible.every((entry) => entry.feedId === 'feedB'), '可见条目不得混入别的源')
})

test('叠加：源 + 未读 filter 只显示该源未读（两条件相乘，不是二选一）', async () => {
  const store = await storeWith([
    item('a1', { readAt: '2026-10-01T00:00:00.000Z' }),
    item('a2'),
    item('b1', { feedId: 'feedB', feedTitle: '源 B' }),
  ])
  store.setFilter('unread')
  store.selectNav({ kind: 'feed', feedId: 'feedA' })

  assert.deepEqual(ids(store.visible()), ['a2'],
    '要同时满足两个条件：本源的已读条目（a1）与别源的未读条目（b1）都得排除')
})

test('虚拟视图与既有 setFilter 等价，不留两套状态', async () => {
  const store = await storeWith(twoFeeds())
  store.setFilter('unread')
  assert.equal(store.get().filter, 'unread', '前置条件：filter 轴确实被切过')

  store.selectNav({ kind: 'virtual' })

  assert.equal(store.get().navSelection.kind, 'virtual')
  assert.equal(store.get().filter, 'all', '切回虚拟视图要把 filter 归位，否则两套过滤状态并存')
  assert.deepEqual(ids(store.visible()), ['a1', 'a2', 'b1'], '虚拟视图 = 聚合视图，行为与初始态一致')
  // filter 轴仍然独立可用 —— 虚拟视图不是第二套过滤状态
  store.setFilter('starred')
  assert.deepEqual(ids(store.visible()), [], 'starred 过滤仍照常生效（三条轴各管一件事）')
})

test('再选中同一个源 = 取消选中，回到虚拟视图', async () => {
  const store = await storeWith(twoFeeds())
  store.selectNav({ kind: 'feed', feedId: 'feedB' })
  assert.deepEqual(ids(store.visible()), ['b1'], '前置条件：第一次选中生效')

  store.selectNav({ kind: 'feed', feedId: 'feedB' })

  // 只比字段不比对象：store 跑在 vm 沙箱里，沙箱造的对象与测试 realm 的原型不同，
  // deepStrictEqual 会为「原型不同」而红 —— 那是夹具假象，不是被测行为。
  assert.equal(store.get().navSelection.kind, 'virtual', '再点同一个源应当取消选中')
  assert.deepEqual(ids(store.visible()), ['a1', 'a2', 'b1'], '取消后回到聚合视图')
})

test('切到源后 selectedId 落到新列表第一条，不指向被过滤掉的条目', async () => {
  const store = await storeWith([
    item('a1'),
    item('b1', { feedId: 'feedB', feedTitle: '源 B' }),
    item('b2', { feedId: 'feedB', feedTitle: '源 B' }),
  ])
  assert.equal(store.get().selectedId, 'a1', '前置条件：初始选中的是 feedA 的条目')

  store.selectNav({ kind: 'feed', feedId: 'feedB' })

  const selectedId = store.get().selectedId
  assert.equal(selectedId, 'b1', '选中项必须落到新列表第一条，否则 j/k 会在看不见的条目上无反应')
  assert.ok(store.visible().some((entry) => entry.id === selectedId), '选中项必须真的在可见列表里')
  assert.notEqual(selectedId, 'a1', '换列表前那条不该还占着 selectedId（它已被过滤掉）')
})

test('已选中某源时切 filter：selectedId 落在该源内第一条，而不是全表第一条', async () => {
  // 这条钉的是 setFilter 的新语义（源 × filter）。既有 setFilter 用例（client-bundle 那几条）
  // 全跑在 virtual 状态下，源条件恒真，所以这条路径此前零覆盖 —— 而它是唯一能把 selectedId
  // 留在源内的入口：若退回「只按 filter 算第一条」，selectedId 会指到源外条目，visible() 里
  // 没有它，j/k 直接失灵。
  const store = await storeWith([
    item('a1'), item('a2'),
    item('b1', { feedId: 'feedB', feedTitle: '源 B' }),
    item('b2', { feedId: 'feedB', feedTitle: '源 B' }),
  ])
  store.selectNav({ kind: 'feed', feedId: 'feedB' })
  assert.equal(store.get().selectedId, 'b1', '前置条件：选源后落在 b1')

  store.setFilter('all')

  const selectedId = store.get().selectedId
  assert.equal(selectedId, 'b1', '切 filter 后仍须留在 feedB 内，不该跳到全表第一条 a1')
  assert.ok(store.visible().some((entry) => entry.id === selectedId), '选中项必须真的在可见列表里')
  assert.ok(store.visible().every((entry) => entry.feedId === 'feedB'), '切 filter 不该把源条件带走')
})

test('applyOverview 把 perFeedUnread 存进 state（左栏角标的数据来源）', async () => {
  const store = await storeWith([
    item('a1'), item('a2', { readAt: '2026-10-01T00:00:00.000Z' }),
    item('b1', { feedId: 'feedB', feedTitle: '源 B' }),
  ])
  assert.deepEqual(store.get().perFeedUnread, { feedA: 1, feedB: 1 },
    'perFeedUnread 必须落到 state；0 未读的源也保留 0 值键（键域 = feeds 表）')
})

/**
 * 导航**光标**（2026-10-10 两列布局任务 6 的返工，按规格 §2.4 补齐）。
 *
 * 规格 §2.4 把 shift+n/p 与 shift+o 写成两件事：
 *   | shift+n / shift+p | 在左栏导航内下/上**移动选中**（跨虚拟视图与源） |
 *   | shift+o           | **打开**导航内当前选中的项（等同点击） |
 * 第一版实现让两者塌缩成一行（navSelection 同时兼任光标与「生效的过滤」）⇒ shift+n 走一行
 * 就等于打开它，shift+o 实际只剩「取消」，规格无从满足。所以拆出一个**纯光标** navCursor：
 * 它只表示「导航里高亮在哪一行」，**不改变**任何过滤结果、不影响 selectedId。
 *
 * 这三条用例钉的就是这条分工：初值 / 移动只动光标 / 打开才落作用域。
 */
test('navCursor 初值 = 与初始 filter 一致的那一行；顶栏换 filter 时光标跟着走', async () => {
  const store = await storeWith(twoFeeds())
  // 只比字段不比对象：store 跑在 vm 沙箱里，deepStrictEqual 会为「原型不同」而红（夹具假象）
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'filter', filter: 'all' },
    '初值必须是「全部」那一行 —— 初始 filter 就是 all，光标所在行即当前生效的视图')

  store.setFilter('unread')
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'filter', filter: 'unread' },
    '顶栏换 filter 就是「当前项换了一行」，光标必须跟着 —— 否则键盘接着 shift+n 会从旧位置跳')
})

test('moveNavCursor 只动光标：navSelection / filter / selectedId / visible() 一律不变', async () => {
  const store = await storeWith(twoFeeds())
  const before = {
    navSelection: { ...store.get().navSelection },
    filter: store.get().filter,
    selectedId: store.get().selectedId,
    visible: ids(store.visible()),
  }

  store.moveNavCursor(1)
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'filter', filter: 'unread' }, '光标应当移到下一行')
  // 「移动 ≠ 打开」的可断言形式：移动之后**生效视图**必须原封不动
  assert.deepEqual({
    navSelection: { ...store.get().navSelection },
    filter: store.get().filter,
    selectedId: store.get().selectedId,
    visible: ids(store.visible()),
  }, before, '移动光标不得改变任何过滤结果 —— 这就是规格 §2.4 的「移动」与「打开」之分')

  store.moveNavCursor(-1)
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'filter', filter: 'all' }, '往回一格应当回到「全部」')

  // 跨过虚拟视图三行进入源列表：光标换成源的形状，而作用域依旧不动
  for (let i = 0; i < 3; i += 1) store.moveNavCursor(1)
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'feed', feedId: 'feedA' }, '第四行是第一个源')
  assert.deepEqual({ ...store.get().navSelection }, { kind: 'virtual' }, '移到源那一行**不是**选中该源')

  // 边界：到头/到尾夹住不动
  store.moveNavCursor(1)
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'feed', feedId: 'feedB' }, '最后一行是第二个源')
  store.moveNavCursor(1)
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'feed', feedId: 'feedB' }, '尾行再往下应当夹住')
  for (let i = 0; i < 9; i += 1) store.moveNavCursor(-1)
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'filter', filter: 'all' }, '首行再往上应当夹住')
})

test('openNavCursor 才落作用域：源行 → selectNav；虚拟视图行 → setFilter（等同鼠标点击）', async () => {
  const store = await storeWith(twoFeeds())

  // 光标走到第二个源（全部→未读→星标→源A→源B）
  for (let i = 0; i < 4; i += 1) store.moveNavCursor(1)
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'feed', feedId: 'feedB' }, '前置条件：光标在源 B 上')
  assert.deepEqual(ids(store.visible()), ['a1', 'a2', 'b1'], '前置条件：此时仍是聚合视图（光标还没打开）')

  store.openNavCursor()
  assert.deepEqual({ ...store.get().navSelection }, { kind: 'feed', feedId: 'feedB' }, '打开源行 = 选中该源')
  assert.deepEqual(ids(store.visible()), ['b1'], '右栏切到该源')
})

test('「源 × filter 叠加」下打开虚拟视图行：filter 生效，而生效的导航项仍是那个源（叠加不塌缩）', async () => {
  // 这条钉的是：键盘「打开虚拟视图行」与鼠标「点顶栏 filter 按钮」必须逐条等价（规格 §2.4
  // 「等同点击」）。若键盘自作主张「退出源作用域」，两条路径就会得到不同状态 —— 那正是
  // 「标签与实现各说各话」的同类缺陷，只是换了个方向。
  const store = await storeWith(twoFeeds())
  store.selectNav({ kind: 'feed', feedId: 'feedB' })   // 先选到一个源（模拟鼠标点左栏）
  const beforeNavSelection = { ...store.get().navSelection }

  // 选定源之后光标落在那一行（feedB 是最后一行），往上走三格才到虚拟视图的「未读」
  for (let i = 0; i < 3; i += 1) store.moveNavCursor(-1)
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'filter', filter: 'unread' }, '前置条件：光标在「未读」行')
  store.openNavCursor()                                 // 打开「未读」那一行
  assert.equal(store.get().filter, 'unread', '打开虚拟视图行 = 该 filter 生效')
  assert.deepEqual({ ...store.get().navSelection }, beforeNavSelection,
    '源作用域仍在 —— 与鼠标点顶栏「未读」是同一条路（规格 §2.1 的源 × filter 叠加）')
  assert.deepEqual(ids(store.visible()), ['b1'], '未读且属于源 B 的只剩 b1（叠加，不是二选一）')
})

/**
 * 列表分页（keyset）的**客户端**契约（2026-10-11 大规模存储任务 6）。
 *
 * 这一层的重点不是「翻页算法」（那在宿主侧，由 tests/overview-paging.test.mjs 用真实 SQLite 钉），
 * 而是**分页不许把不变量弄破**：
 *  ① 续页是**追加**，不是替换（替换会让用户翻到第二页时第一页消失）；
 *  ② 每一页都以宿主回包为准整体覆盖账目 —— 绝不能在第二页开始「按本地看得见的条目派生」
 *     （那正是任务 9 的幽灵未读，只是发作得晚一点、更难查）；
 *  ③ 游标原样回带；缺省 = 到底，不再发请求（发了会让列表原地重复一批）。
 */
test('分页：续页是追加到列表尾部，不是替换（第一页必须还在）', async () => {
  const { store, pageCalls } = await storeWithPages(
    [item('a1'), item('a2')], 'CURSOR-1', [item('a3'), item('a4')],
  )
  assert.deepEqual(ids(store.get().items), ['a1', 'a2'], '前置条件：第一页两条')
  assert.equal(store.get().nextCursor, 'CURSOR-1', '宿主给的游标必须落到 state')

  await store.loadMore()

  assert.deepEqual(ids(store.get().items), ['a1', 'a2', 'a3', 'a4'],
    '续页必须**追加**：替换会让翻到第二页时第一页整个消失')
  assert.deepEqual(pageCalls, ['CURSOR-1'], '客户端必须把宿主给的游标**原样**回带')
  assert.equal(store.get().nextCursor, undefined, '第二页没有 nextCursor ⇒ 到底，state 必须跟着清空')
})

test('分页：每一页都以宿主回包为准整体覆盖账目，绝不在第二页开始派生', async () => {
  // 关键构造：第二页的 items 里**一条未读都没有**，而宿主回包说 unread = 3。
  // 任何「按追加后的本地 items 重算账」的实现都会把 3 算成 0（或把第一页不可见的账抹掉）
  // —— 那正是幽灵未读（左栏各源之和 ≠ 顶栏总未读）在翻页处的复现形态。
  const first = [item('a1'), item('a2')]
  const second = [item('a3', { readAt: '2026-10-01T00:00:00.000Z' })]
  const exports = loadExports({
    pages: {
      base: { ...overviewOf(first), nextCursor: 'C2' },
      C2: {
        feeds: [{ id: 'feedA', title: '源 A' }],
        folders: [],
        items: second,
        // 宿主按**全量表**记账：本地只看得见 3 条，账目却是 5
        unread: 5,
        perFeedUnread: { feedA: 5 },
        refreshed: false,
      },
    },
  })
  const store = exports.createReaderStore()
  await store.load('overview')
  assert.deepEqual(store.get().perFeedUnread, { feedA: 2 }, '前置条件：第一页的账来自宿主回包')

  await store.loadMore()

  assert.equal(store.get().unread, 5, '总未读必须取第二页回包的值（本地派生会算成本地看得见的条数）')
  assert.deepEqual(store.get().perFeedUnread, { feedA: 5 },
    '每源账目必须整体覆盖第二页回包 —— 翻页不是「换一套算法」的理由')
})

test('分页：没有续页游标时 loadMore 不发请求（到底了就别再问）', async () => {
  const { store, pageCalls } = await storeWithPages([item('a1')], undefined, undefined)
  assert.equal(store.get().nextCursor, undefined, '前置条件：宿主说这就到底了')
  await store.loadMore()
  assert.deepEqual(pageCalls, [], '到底之后再取一次会让宿主把缺省游标当第一页 ⇒ 列表原地重复一批')
  assert.deepEqual(ids(store.get().items), ['a1'], '列表不该被一次多余的请求改写')
})

test('分页：在途时忽略重复的 loadMore（防连点堆请求）', async () => {
  const { store, pageCalls } = await storeWithPages([item('a1')], 'C1', [item('a2')])
  // 不 await 第一次：此刻 loadingMore 必须为真，第二次当场被挡回
  const pending = store.loadMore()
  const second = store.loadMore()
  await Promise.all([pending, second])
  assert.deepEqual(pageCalls, ['C1'], '连点只该发一次请求，实际发了 ' + pageCalls.length + ' 次')
  assert.deepEqual(ids(store.get().items), ['a1', 'a2'], '重复请求不该把同一页追加两遍')
})

test('toggleNav 翻转左栏显隐（供任务 6 的 u 键接线，本任务不改键位）', async () => {
  const store = await storeWith(twoFeeds())
  assert.equal(store.get().navVisible, true, '前置条件：左栏默认可见')

  store.toggleNav()
  assert.equal(store.get().navVisible, false, '第一次应当收起')

  store.toggleNav()
  assert.equal(store.get().navVisible, true, '第二次应当再展开')
})

test('搜索翻页、换词和退出共用阅读列表，迟到的旧回包不能覆盖当前结果', async () => {
  const pending = []
  const baseline = item('baseline')
  const store = loadExports({
    ...overviewOf([baseline]),
    search: (query, signal) => new Promise((resolve) => pending.push({ query, signal, resolve })),
  }).createReaderStore()
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  const ids = () => Array.from(store.visible(), (entry) => entry.id)
  await store.load('overview')
  store.submitSearch({ text: '旧词' })
  store.submitSearch({ text: '支付' })
  assert.equal(pending[0].signal.aborted, true)
  pending[1].resolve({ items: [item('first')], nextCursor: 'next' })
  await settle()
  assert.deepEqual(ids(), ['first'])
  pending[0].resolve({ items: [item('stale')] })
  await settle()
  assert.deepEqual(ids(), ['first'])
  const more = store.loadMore()
  assert.equal(pending[2].query.cursor, 'next')
  pending[2].resolve({ items: [item('second')] })
  await more
  assert.deepEqual(ids(), ['first', 'second'])
  store.setFilter('starred')
  assert.equal(pending[3].query.starred, true)
  assert.equal(pending[3].query.cursor, undefined)
  store.submitSearch()
  assert.equal(pending[3].signal.aborted, true)
  pending[3].resolve({ items: [item('stale-starred')] })
  await settle()
  assert.equal(store.get().search, undefined)
  assert.deepEqual(Array.from(store.get().items, (entry) => entry.id), ['baseline'])
})

test('搜索刷新废弃旧续页，沿新游标恢复已加载窗口和选中项', async () => {
  const pending = []
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  const baseline = overviewOf([item('head')])
  const store = loadExports({
    ...baseline,
    request: (endpoint) => endpoint === 'refresh' ? baseline : undefined,
    search: (query, signal) => new Promise((resolve) => pending.push({ query, signal, resolve })),
  }).createReaderStore()
  const ids = () => Array.from(store.visible(), ({ id }) => id)
  await store.load('overview')
  store.submitSearch({ text: '支付' })
  pending[0].resolve({ items: [item('head')], nextCursor: 'p2' })
  await settle()
  const page = store.loadMore()
  pending[1].resolve({ items: [item('selected')], nextCursor: 'p3' })
  await page
  store.select('selected')
  const stalePage = store.loadMore()
  const revision = store.get().searchRevision
  const refresh = store.load('refresh')
  assert.equal(pending[2].signal.aborted, true)
  assert.equal(store.get().nextCursor, undefined)
  pending[2].resolve({ items: [item('stale')], nextCursor: 'stale-cursor' })
  await stalePage
  assert.deepEqual(ids(), ['head', 'selected'])
  await settle()
  assert.equal(pending[3].query.cursor, undefined)
  pending[3].resolve({ items: [item('new'), item('head')], nextCursor: 'new-p2' })
  await settle()
  assert.equal(pending[4]?.query.cursor, 'new-p2')
  pending[4].resolve({ items: [item('selected')], nextCursor: 'new-p3' })
  await refresh
  assert.deepEqual(ids(), ['new', 'head', 'selected'])
  assert.equal(store.get().selectedId, 'selected')
  assert.equal(store.get().nextCursor, 'new-p3')
  assert.equal(store.get().searchRevision, revision + 1)
})

test('搜索标读保留选中项至移开，退订和清理后重查并丢弃已删除结果', async () => {
  const first = item('first')
  const second = item('second')
  const third = item('third', { feedId: 'feedB' })
  const overview = overviewOf([first, second, third])
  const queries = []
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  let removed = false
  let cleaned = false
  const store = loadExports({
    ...overview,
    request: (endpoint) => {
      if (endpoint === 'removeFeed') { removed = true; return { removed: 1, items: 2 } }
      if (endpoint === 'cleanup') { cleaned = true; return { deleted: 1, freedChars: 12 } }
      if (endpoint === 'overview' && cleaned) return { ...overviewOf([]), feeds: overviewOf([third]).feeds }
      if (endpoint === 'overview' && removed) return overviewOf([third])
      if (endpoint === 'markRead') return { changed: 1, unread: 2, perFeedUnread: { feedA: 1, feedB: 1 } }
      return undefined
    },
    search: (query) => {
      queries.push(query)
      if (cleaned) return { items: [] }
      return removed ? { items: [third], nextCursor: 'new-page' } : { items: [first, second], nextCursor: 'old-page' }
    },
  }).createReaderStore()
  const ids = () => Array.from(store.visible(), ({ id }) => id)
  await store.load('overview')
  store.selectNav({ kind: 'feed', feedId: 'feedA' })
  store.submitSearch({ text: '支付', read: 'unread' })
  await settle()
  assert.equal(queries.at(-1).feedId, 'feedA')
  await store.markRead('first')
  assert.deepEqual(ids(), ['first', 'second'])
  store.selectRelative(1)
  assert.deepEqual(ids(), ['second'])
  assert.equal(store.get().selectedId, 'second')
  await store.removeFeed('feedA')
  assert.equal(queries.at(-1).cursor, undefined)
  assert.equal(queries.at(-1).feedId, undefined)
  assert.deepEqual(ids(), ['third'])
  assert.equal(store.get().selectedId, 'third')
  assert.equal(store.get().nextCursor, 'new-page')
  await store.cleanup()
  assert.equal(queries.at(-1).cursor, undefined)
  assert.deepEqual(ids(), [])
  assert.equal(store.get().selectedId, undefined)
  assert.equal(store.get().nextCursor, undefined)
})

test('刷新途中换筛选时，刷新结果按新筛选重查并更新全局未读账', async () => {
  const row = item('current')
  const newRow = item('new', { starred: true })
  const requests = []
  let resolveRefresh
  const refreshReply = new Promise((resolve) => { resolveRefresh = resolve })
  const store = loadExports({
    ...overviewOf([row]),
    request: (endpoint) => endpoint === 'refresh' ? refreshReply : undefined,
    search: (query) => {
      requests.push(query)
      return { items: query.starred ? [newRow] : [row], nextCursor: 'page' }
    },
  }).createReaderStore()
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  await store.load('overview')
  store.submitSearch({ text: '支付' })
  await settle()
  const refresh = store.load('refresh')
  store.setFilter('starred')
  await settle()
  resolveRefresh(overviewOf([row, newRow]))
  await refresh
  assert.equal(requests.length, 3)
  assert.equal(requests.at(-1).starred, true)
  assert.equal(requests.at(-1).cursor, undefined)
  assert.equal(store.get().unread, 2)
  assert.deepEqual(Array.from(store.visible(), ({ id }) => id), ['new'])
})


/**
 * 等一个异步动作落地（selectNav 内部是 `void reload()`，不返回 Promise）。
 * 5ms 轮询 + 1s 上限：比固定 sleep 稳，也不会在慢机器上假红。
 */
async function waitFor(predicate, label) {
  const deadline = Date.now() + 1000
  for (;;) {
    if (predicate()) return
    if (Date.now() >= deadline) throw new Error('等待超时：' + label)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** 最后一次 overview 调用的 payload：selectNav 还会顺带写 saveViewPreferences，不能取 calls.at(-1)。 */
const lastOverviewPayload = (calls) => [...calls].reverse().find(([endpoint]) => endpoint === 'overview')?.[1]

// ── R14：订阅源范围必须交给宿主 ─────────────────────────────────────────────
//
// 病象：选中一个低产源时，列表只在「全局第一页」里按 feedId 过滤 —— 库里 648 条、
// 源内 27 条，只有 2 条落在第一页，界面就只显示 2 条。判据是「选源必须发带 feedId 的
// overview」，而不是「visible() 看起来对了」（本地过滤也能让 visible() 看起来对）。

test('R14 选源向宿主取源范围（feedId），取消选源重新取跨源第一页', async () => {
  const exports = loadExports(overviewOf(twoFeeds()))
  const store = exports.createReaderStore()
  await store.load('overview')
  const calls = exports.__calls()
  calls.length = 0

  store.selectNav({ kind: 'feed', feedId: 'feedB' })
  await waitFor(() => calls.length >= 1, '选源后的 overview 重取')
  // 只断言范围三字段：载荷里还有显示窗的 todayFrom（与范围正交），整包 deepEqual 会把
  // 「今天的起点」也钉进来，换日跑测试就红 —— 那不是这条用例要守的东西。
  const selected = lastOverviewPayload(calls)
  assert.equal(selected?.feedId, 'feedB',
    '选源必须把 feedId 交给宿主 —— 不能拿全局第一页在本地过滤')
  assert.equal(selected?.folder, undefined)
  assert.equal(selected?.tagId, undefined)

  store.selectNav({ kind: 'feed', feedId: 'feedB' })
  await waitFor(() => calls.length >= 2, '取消选源后的 overview 重取')
  const cancelled = lastOverviewPayload(calls)
  assert.equal(cancelled?.feedId, undefined,
    '再点同一个源 = 取消选中，必须重新取跨源第一页（旧列表是源范围的，不能直接复用）')
  assert.equal(cancelled?.folder, undefined)
  assert.equal(cancelled?.tagId, undefined)
})

test('R14 源范围的续页带 feedId（与第一页同一份范围）', async () => {
  const second = overviewOf([item('b2', { feedId: 'feedB', feedTitle: '源 B' })])
  const exports = loadExports({ pages: { base: { ...overviewOf(twoFeeds()), nextCursor: 'C1' }, C1: second } })
  const store = exports.createReaderStore()
  await store.load('overview')

  store.selectNav({ kind: 'feed', feedId: 'feedB' })
  await waitFor(() => store.get().nextCursor === 'C1', '选源重取落地')
  const calls = exports.__calls()
  await store.loadMore()
  const page = lastOverviewPayload(calls)
  assert.equal(page?.cursor, 'C1', '游标原样回带')
  assert.equal(page?.feedId, 'feedB',
    '续页必须带与第一页同一份范围；只带游标会让源页的下一页退化成跨源')
})


test('R14 恢复视图：恢复到某个源时，首屏之后按源重取一次（重开面板不回到「全局页里的 2 条」）', async () => {
  const preferences = { navSelection: { kind: 'feed', feedId: 'feedB' }, filter: 'all', navVisible: true }
  const exports = loadExports(overviewOf(twoFeeds()), async (endpoint) => {
    if (endpoint === 'viewPreferences') return { preferences }
    return undefined
  })
  const store = exports.createReaderStore()
  await store.load('overview')

  const calls = exports.__calls()
  await waitFor(
    () => calls.some(([endpoint, payload]) => endpoint === 'overview' && payload?.feedId === 'feedB'),
    '恢复后按源重取',
  )
  assert.deepEqual({ ...store.get().navSelection }, { kind: 'feed', feedId: 'feedB' },
    '恢复出的源选择必须留在 state 里；重取只是把「哪一页」换成源范围')
})

test('退订当前选中的源：重取不带已删的 feedId（真机 2026-11-28 的 not-found 报错）', async () => {
  // 病象：在 GUI 里退订一个正被选中的源，界面红字 `not-found: 订阅源不存在：<url>`，
  // 但订阅其实已经删掉了（服务端日志写着「退订 …（连带删除 N 条条目）」）。
  // 根因：removeFeed 删完直接 reload，而 navSelection 还指着这个源 ⇒ overview 带着已删的
  // feedId 去取页，宿主如实回 not-found。deleteFolder / deleteTag 都有「当前所在范围被删
  // 就回落虚拟视图」这条规则，退订是唯一漏掉的一处。
  const exports = loadExports(overviewOf([
    item('a1'),
    item('b1', { feedId: 'feedB', feedTitle: '源 B' }),
  ]), (endpoint) => {
    if (endpoint === 'removeFeed') return { removed: 1, items: 1 }
    return undefined
  })
  const store = exports.createReaderStore()
  const calls = exports.__calls()
  // 只挑 overview：reload 之后还有 duplicateHints 等旁路调用，看「最后一次调用」会看错对象。
  const overviewPayloads = () => calls.filter(([endpoint]) => endpoint === 'overview').map(([, payload]) => payload)
  await store.load('overview')
  store.selectNav({ kind: 'feed', feedId: 'feedA' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(overviewPayloads().at(-1).feedId, 'feedA', '前提：选中源之后确实按该源取页')

  await store.removeFeed('feedA')

  assert.equal(overviewPayloads().at(-1).feedId, undefined,
    '退订后不许再按已删的源范围取页 —— 宿主会回 not-found，用户看到的是「退订报错」')
  assert.equal(store.get().navSelection.kind, 'virtual', '当前范围被删 ⇒ 回落虚拟视图')
  assert.equal(store.get().navCursor.kind, 'filter', '光标也不许停在一个已不存在的源上')
  assert.equal(store.get().notices.filter((notice) => notice.level === 'error').length, 0, '退订成功不该留错误')
  assert.equal(store.get().loadError, undefined, '退订成功不动取数失败通道')
})

test('deleteTag：仅光标停在被删标签上时回落当前 filter，不写盘也不重取；选中它时回落并写盘重取', async () => {
  const initial = overviewStub({
    items: [item('a1', { tagIds: ['t1'] })],
    tags: [{ id: 't1', name: '技术', createdAt: '2026-10-06T00:00:00.000Z', itemCount: 1 }],
  })
  const exports = loadExports(initial, (endpoint) => {
    if (endpoint === 'deleteTag') return { deleted: true }
    return undefined
  })
  const store = exports.createReaderStore()
  const calls = exports.__calls()
  const countOf = (name) => calls.filter(([endpoint]) => endpoint === name).length
  await store.load('overview')
  store.setFilter('unread')
  await new Promise((resolve) => setImmediate(resolve))
  // 移动光标到标签行（filter:all/unread/starred → feedA → tag:t1）
  store.moveNavCursor(1)
  store.moveNavCursor(1)
  store.moveNavCursor(1)
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'tag', tagId: 't1' }, '前提：光标停在标签行')
  const savesBefore = countOf('saveViewPreferences')
  const loadsBefore = countOf('overview')

  await store.deleteTag('t1')
  assert.deepEqual({ ...store.get().navSelection }, { kind: 'virtual' }, '未选中该标签时作用域不动')
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'filter', filter: 'unread' }, '悬空光标回落当前 filter')
  assert.equal(countOf('saveViewPreferences'), savesBefore, '仅光标回落不触发写盘')
  assert.equal(countOf('overview'), loadsBefore, '未选中被删标签时不重取 overview')

  // 再测「选中该标签时删掉」：回落 virtual + all + 光标 all + 写盘 + 重取
  const exports2 = loadExports(initial, (endpoint) => {
    if (endpoint === 'deleteTag') return { deleted: true }
    return undefined
  })
  const store2 = exports2.createReaderStore()
  const calls2 = exports2.__calls()
  await store2.load('overview')
  store2.selectNav({ kind: 'tag', tagId: 't1' })
  await new Promise((resolve) => setImmediate(resolve))
  const saves2 = calls2.filter(([endpoint]) => endpoint === 'saveViewPreferences').length
  const loads2 = calls2.filter(([endpoint]) => endpoint === 'overview').length

  await store2.deleteTag('t1')
  assert.deepEqual({ ...store2.get().navSelection }, { kind: 'virtual' })
  assert.equal(store2.get().filter, 'all')
  assert.deepEqual({ ...store2.get().navCursor }, { kind: 'filter', filter: 'all' })
  assert.equal(calls2.filter(([endpoint]) => endpoint === 'saveViewPreferences').length, saves2 + 1, '选中被删必须写盘')
  assert.equal(calls2.filter(([endpoint]) => endpoint === 'overview').length, loads2 + 1, '选中被删必须重取')
})

test('renameFolder / deleteFolder：同步迁移或清理 navCursor 与 foldedFolders（仅光标/折叠变化不写盘）', async () => {
  let current = overviewStub({
    items: [item('a1')],
    feeds: [{ id: 'feedA', title: '源 A', folder: '旧名' }],
    folders: [{ name: '旧名', feedIds: ['feedA'] }],
  })
  const exports = loadExports(current, (endpoint, payload) => {
    if (endpoint === 'overview') return current
    if (endpoint === 'renameFolder') {
      const next = payload.to.trim()
      current = overviewStub({
        items: [item('a1')],
        feeds: [{ id: 'feedA', title: '源 A', folder: next }],
        folders: [{ name: next, feedIds: ['feedA'] }],
      })
      return { folders: current.folders }
    }
    if (endpoint === 'deleteFolder') {
      current = overviewStub({
        items: [item('a1')],
        feeds: [{ id: 'feedA', title: '源 A' }],
        folders: [],
      })
      return { folders: [], detached: 1 }
    }
    return undefined
  })
  const store = exports.createReaderStore()
  const calls = exports.__calls()
  const savesCount = () => calls.filter(([endpoint]) => endpoint === 'saveViewPreferences').length
  await store.load('overview')
  store.toggleFolder('旧名')
  assert.equal(store.get().foldedFolders.has('旧名'), true, '前提：旧名已折叠')
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'folder', folder: '旧名' }, '前提：仅光标停在旧名')
  const savesBefore = savesCount()

  await store.renameFolder('旧名', ' 新名 ')
  assert.deepEqual({ ...store.get().navSelection }, { kind: 'virtual' }, '未选中文件夹时作用域不动')
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'folder', folder: '新名' }, '光标必须随改名迁移')
  assert.equal(store.get().foldedFolders.has('旧名'), false, '折叠集合不得残留旧名')
  assert.equal(store.get().foldedFolders.has('新名'), true, '折叠集合必须迁到新名')
  assert.equal(savesCount(), savesBefore, '仅光标/折叠迁移不触发写盘')

  await store.deleteFolder('新名')
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'filter', filter: 'all' }, '删除后悬空光标回落')
  assert.equal(store.get().foldedFolders.has('新名'), false, '删除后折叠集合剔除旧键')
})

test('快照刷新（普通与搜索）：选中仍在但 navCursor 失效时回落当前 filter，不触发写盘', async () => {
  let current = overviewStub({
    items: [item('a1'), item('b1', { feedId: 'feedB', feedTitle: '源 B' })],
    tags: [{ id: 't1', name: '技术', createdAt: '2026-10-06T00:00:00.000Z', itemCount: 1 }],
  })
  const exports = loadExports(current, (endpoint) => {
    if (endpoint === 'overview') return current
    if (endpoint === 'searchItems') return { items: [item('a1')] }
    return undefined
  })
  const store = exports.createReaderStore()
  const calls = exports.__calls()
  const savesCount = () => calls.filter(([endpoint]) => endpoint === 'saveViewPreferences').length
  await store.load('overview')
  store.setFilter('starred')
  await new Promise((resolve) => setImmediate(resolve))
  // setFilter('starred') 已把光标带到 starred，再下移 1 格即 feedA
  store.moveNavCursor(1)
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'feed', feedId: 'feedA' })
  const savesBefore = savesCount()

  // 快照里 feedA 消失（但 navSelection 仍是 virtual）
  current = overviewStub({ items: [item('b1', { feedId: 'feedB', feedTitle: '源 B' })] })
  await store.load('overview')
  assert.deepEqual({ ...store.get().navSelection }, { kind: 'virtual' })
  assert.equal(store.get().filter, 'starred', '选中未失效时不得重置 filter')
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'filter', filter: 'starred' }, '普通刷新：悬空光标回落当前 filter')
  assert.equal(savesCount(), savesBefore, '仅光标回落不触发写盘')

  // 搜索分支：feedA 已消失，从 starred 下移 1 格即 feedB，再让刷新快照移除 feedB
  store.submitSearch({ text: 'a1' })
  await new Promise((resolve) => setImmediate(resolve))
  store.moveNavCursor(1)
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'feed', feedId: 'feedB' })
  const savesBeforeSearch = savesCount()
  current = overviewStub({ items: [] })
  await store.load('overview')
  assert.deepEqual({ ...store.get().navCursor }, { kind: 'filter', filter: 'starred' }, '搜索分支：悬空光标回落当前 filter')
  assert.equal(savesCount(), savesBeforeSearch, '搜索分支仅光标回落不触发写盘')
})
