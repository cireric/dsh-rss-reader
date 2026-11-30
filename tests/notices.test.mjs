/**
 * FR-03 01：通知队列的纯函数层 + store 计时层。
 *
 * 为什么分两层：
 *  - 纯函数层钉队列语义（合并 / 上限 / 丢最旧 / 剩余毫秒），可以在没有时钟与 DOM 的情况下
 *    把「哪条还在、哪条被丢、id 与位置怎么变」逐项断言；
 *  - store 层钉接线：定时器归 store、`deps.now` / `deps.setTimeout` 是唯一时钟来源，
 *    因而暂停 / 恢复 / 清空都能用假定时器同步验证，不靠真等 10 秒赌机器速度。
 *
 * 测试对象是**构建产物** lib/client.js（客户端半只出单文件 bundle）：入口把队列纯函数
 * re-export 出来，理由与 routeKey / buildSourcePackOpml 的「仅供单测取用」相同。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { loadClientModule } from './helpers/client-channel.mjs'

const { exports, sandbox: bundleSandbox } = loadClientModule()

/**
 * 在 **bundle 所在 realm** 造 Error：store 的 `failure instanceof Error` 用的是 bundle 的
 * Error 构造器（vm 跨 realm，测试本域的 `new Error` instanceof 为 false ⇒ 消息会退化成
 * `String(failure)` 的 `"Error: …"`）。见 docs/pitfalls.md §2.12。
 */
const bundleError = (message) => vm.runInContext('new Error(' + JSON.stringify(message) + ')', bundleSandbox)

/** 捕获式假时钟：到点才执行，且执行过程中新排的定时器也按到期顺序继续。 */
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

/** 只驱动 store 的最小依赖：不 load、不渲染，因此通道只需返回空对象。 */
function openStore() {
  const clock = fakeClock()
  const calls = []
  const store = exports.createReaderStore({
    rpc: async (endpoint, payload) => { calls.push({ endpoint, payload }); return {} },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    open: () => {},
    saveFile: () => {},
    log: () => {},
    newAbortController: () => ({ abort() {}, signal: undefined }),
  })
  return { store, clock, calls }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

test('N2/N3 通知队列：入队合并、上限 3 丢最旧、合并刷新计时并移到队尾', () => {
  assert.equal(exports.NOTICE_MAX, 3, 'D16：上限是常量 3，不设配置')

  let notices = []
  let nextId = 1
  const push = (level, message, now) => {
    const outcome = exports.enqueueNotice(notices, nextId, level, message, now, 10_000)
    notices = outcome.notices
    nextId = outcome.nextId
    return outcome
  }

  const a = push('success', '已创建文件夹「A」', 0)
  const b = push('info', '信息 B', 100)
  const c = push('error', '失败 C', 200)
  assert.deepEqual(Array.from(notices, (notice) => notice.message), ['已创建文件夹「A」', '信息 B', '失败 C'],
    '新通知入队尾，渲染顺序旧→新')

  // 同 level + 同 message：不新增、id 保持、计时重置、移到队尾
  const merged = push('success', '已创建文件夹「A」', 500)
  assert.equal(merged.mergedId, a.notices[0].id, '合并必须复用旧条目 id')
  assert.equal(merged.notices.length, 3, '合并不许增加条数')
  assert.deepEqual(Array.from(merged.notices, (notice) => notice.message), ['信息 B', '失败 C', '已创建文件夹「A」'],
    '合并后必须移到队尾')
  assert.equal(merged.notices.at(-1).id, a.notices[0].id, '合并保持原 id')
  assert.equal(merged.notices.at(-1).enqueuedAt, 500, '合并必须刷新入队时刻')
  assert.equal(merged.notices.at(-1).deadline, 10_500, '合并必须按当下时长重排到期时刻')

  // 不同 level + 同 message 不算同一条：失败与成功是两类语义
  const otherLevel = push('info', '已创建文件夹「A」', 600)
  assert.equal(otherLevel.mergedId, undefined, '级别不同不许合并')

  // 上限：第 4 条入队时丢队首（最旧），同时报告被丢 id
  const d = push('success', '新条目 D', 700)
  assert.equal(d.notices.length, 3, '超过上限必须立即收敛到 3 条')
  assert.equal(d.notices.some((notice) => notice.message === '信息 B'), false, '被丢的必须是最旧一条')
  assert.deepEqual(Array.from(d.droppedIds), [c.notices[2].id], '丢队首时要把 id 报给调用方（清定时器）')
  assert.deepEqual(Array.from(d.notices, (notice) => notice.message), ['已创建文件夹「A」', '已创建文件夹「A」', '新条目 D'])

  const removed = exports.removeNotice(d.notices, d.notices[1].id)
  assert.equal(removed.length, 2, 'dismiss 只移除指定条目')
  assert.equal(removed.some((notice) => notice.id === d.notices[1].id), false)
  assert.equal(exports.removeNotice(removed, 99_999), removed, '移除不存在的 id 返回原数组，不制造空渲染')
})

test('N4 通知计时：入队起算、到点自动移除、时长只影响之后入队的通知', async () => {
  const { store, clock } = openStore()
  assert.equal(store.get().noticeDurationMs, 10_000, '默认停留 10 秒')

  store.notify('success', '成功')
  assert.equal(store.get().notices.length, 1)
  assert.equal(store.get().notices[0].deadline, 10_000, '计时从入队时刻起算')
  assert.deepEqual(clock.pending(), [{ ms: 10_000, due: 10_000 }], '每条通知一个独立定时器')

  // 改时长只影响之后入队的通知，不回溯已在队列里的这一条
  store.setNoticeDurationMs(1_000)
  await flush()
  assert.equal(store.get().noticeDurationMs, 1_000, '改完立即生效')
  assert.equal(store.get().notices[0].deadline, 10_000, '已在队列里的通知不回溯改到期时刻')

  store.notify('info', '短时长')
  assert.equal(store.get().notices[1].deadline, 1_000, '之后入队的新通知用 1 秒')

  clock.advance(11_000)
  assert.equal(store.get().notices.length, 0, '到点自动移除（两条各自按自己的到期时刻）')
  assert.equal(clock.size(), 0, '移除后不许留下悬挂定时器')
})

test('N5 通知暂停：暂停保存剩余毫秒，恢复后按剩余时间消失', async () => {
  const { store, clock } = openStore()
  store.setNoticeDurationMs(1_000)
  await flush()
  store.notify('success', '悬停我')
  const id = store.get().notices[0].id
  assert.equal(clock.pending()[0].ms, 1_000, '前置：1 秒定时器已武装')

  clock.advance(400)
  store.pauseNotice(id)
  assert.equal(clock.size(), 0, '暂停必须清掉定时器')
  clock.advance(5_000)
  assert.equal(store.get().notices.length, 1, '暂停期间超时也不许消失')
  assert.equal(store.get().notices[0].message, '悬停我')

  store.resumeNotice(id)
  assert.equal(store.get().notices[0].deadline, 6_000, '恢复时按剩余 600ms 重排到期时刻')
  assert.deepEqual(clock.pending(), [{ ms: 600, due: 6_000 }], '恢复只按剩余毫秒重排，不重新起算 1 秒')
  clock.advance(600)
  assert.equal(store.get().notices.length, 0, '剩余时间到点后消失')

  // pointerenter 与 focusin 可能同时压住同一条：任意一个先离开都不许提前恢复计时
  store.notify('info', '双重暂停')
  const second = store.get().notices[0].id
  store.pauseNotice(second)
  store.pauseNotice(second)
  store.resumeNotice(second)
  assert.equal(clock.size(), 0, '仍有一个暂停源时不许恢复计时')
  store.resumeNotice(second)
  assert.equal(clock.pending().length, 1, '两个暂停源都离开后才恢复计时')
})

test('N6 通知关闭：dismissNotice(id) 只移除指定条目，合并保持身份', async () => {
  const { store, clock } = openStore()
  store.notify('success', '成功一')
  store.notify('error', '失败二')
  const [first, second] = store.get().notices
  assert.equal(clock.size(), 2)

  store.dismissNotice(first.id)
  assert.deepEqual(Array.from(store.get().notices, (notice) => notice.id), [second.id], '只移除被点的那一条')
  assert.equal(clock.size(), 1, '被移除条目的定时器必须清掉，另一条保留')

  store.notify('success', '成功一')
  assert.equal(store.get().notices.length, 2, '同文案再次出现时是新条目（旧的已关闭），不与已关闭条目合并')
  assert.notEqual(store.get().notices[1].id, first.id, '关闭后 id 不复用')
})

test('N13 通知时长归一化：只认 1000–60000 的有限整数，坏值回落默认', async () => {
  const { store, calls } = openStore()
  for (const bad of [0, 999, 60_001, 1_500.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    store.setNoticeDurationMs(bad)
    await flush()
    assert.equal(store.get().noticeDurationMs, 10_000, '坏值必须回落默认：' + String(bad))
  }
  store.setNoticeDurationMs(1_000)
  await flush()
  assert.equal(store.get().noticeDurationMs, 1_000, '下界 1000ms 合法')
  store.setNoticeDurationMs(60_000)
  await flush()
  assert.equal(store.get().noticeDurationMs, 60_000, '上界 60000ms 合法')
  const saved = calls.filter((call) => call.endpoint === 'saveViewPreferences').at(-1)
  assert.ok(saved !== undefined, '改时长必须走既有视图偏好写盘路径')
  assert.equal(saved.payload.preferences.noticeDurationMs, 60_000, '落盘字段名是 noticeDurationMs')
})

test('N17 通知生命周期：切视图保留、flushViewMemory 清空队列与全部定时器', async () => {
  const { store, clock } = openStore()
  store.notify('success', '切视图也要在')
  store.notify('info', '第二条')
  assert.equal(clock.size(), 2)

  store.toggleFeeds()
  assert.equal(store.get().view, 'feeds')
  assert.equal(store.get().notices.length, 2, '通知是全局层，切视图必须保留')

  store.flushViewMemory()
  assert.equal(store.get().notices.length, 0, '面板卸载清空通知队列')
  assert.equal(clock.size(), 0, '面板卸载清掉全部通知定时器')
})

test('首个真实入口：新建文件夹成功走 notify，旧 state.notice 已删除', async () => {
  const clock = fakeClock()
  const store = exports.createReaderStore({
    rpc: async (endpoint, payload) => {
      if (endpoint === 'createFolder') return { folders: [{ name: String(payload.name).trim(), feedIds: [] }] }
      if (endpoint === 'overview') {
        return { feeds: [], items: [], folders: [{ name: '工作', feedIds: [] }], tags: [], unread: 0, perFeedUnread: {}, refreshed: false }
      }
      return {}
    },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    open: () => {},
    saveFile: () => {},
    log: () => {},
    newAbortController: () => ({ abort() {}, signal: undefined }),
  })

  await store.createFolder(' 工作 ')
  const notices = store.get().notices
  assert.equal(notices.length, 1, '成功必须入通知队列')
  assert.equal(notices[0].level, 'success')
  assert.equal(notices[0].message, '已创建文件夹「工作」', '文案原样搬运（名字 trim 后的原文案）')
  assert.equal('notice' in store.get(), false, '旧 state.notice 字段已删除（全量机器判据见 typecheck）')
  assert.equal(store.get().folders[0].name, '工作', '目录回包照旧落到 state')
})

test('N5b 暂停期间同文案合并：计时刷新但保持暂停，恢复后按新时长走完', async () => {
  const { store, clock } = openStore()
  store.setNoticeDurationMs(1_000)
  await flush()
  store.notify('info', '重复消息')
  const id = store.get().notices[0].id
  store.pauseNotice(id)
  assert.equal(clock.size(), 0, '前置：悬停已暂停')

  // 暂停期间又触发同文案：队列合并且计时刷新，但读者仍未离开 → 必须继续暂停。
  store.notify('info', '重复消息')
  assert.equal(store.get().notices.length, 1, '同文案合并不增加条数')
  assert.equal(store.get().notices[0].id, id, '合并保持 id')
  assert.equal(clock.size(), 0, '合并不得让暂停中的通知偷偷开始计时')
  clock.advance(5_000)
  assert.equal(store.get().notices.length, 1, '暂停期间超过新时长仍在')

  store.resumeNotice(id)
  assert.deepEqual(clock.pending(), [{ ms: 1_000, due: 6_000 }], '恢复后按合并时刷新的整段新时长重排')
  clock.advance(1_000)
  assert.equal(store.get().notices.length, 0, '新时长到点后消失')
})

/* ── FR-03 03：取数失败写 loadError，不进通知队列 ─────────────────────────────── */

/** 最小合法的 overview 回包：applyOverview / applyAccount 只读这些字段。 */
function overviewFixture(extra = {}) {
  return { feeds: [], items: [], folders: [], tags: [], unread: 0, perFeedUnread: {}, refreshed: false, ...extra }
}

/**
 * 取数失败测试专用的 store：三个取数入口各自可切「失败 / 成功」。
 *
 * 为什么要三份开关而不是一个：本票的核心不变量是「下一次**同类**取数成功才清」——
 * 用同一个开关会让「续页成功却因为 overview 没重取而没清」之类的错误实现也通过。
 * viewPreferences / duplicateHints / saveViewPreferences 是 load 顺路会碰到的端点，给最小回包。
 */
function openDataStore({ overview = 'ok', loadMore = 'ok', search = 'ok', removeFeed = 'ok' } = {}) {
  const clock = fakeClock()
  const modes = { overview, loadMore, search, removeFeed }
  const calls = []
  const store = exports.createReaderStore({
    rpc: async (endpoint, payload) => {
      calls.push({ endpoint, payload })
      if (endpoint === 'viewPreferences') return { preferences: undefined }
      if (endpoint === 'duplicateHints') return { hints: [] }
      if (endpoint === 'saveViewPreferences') return {}
      if (endpoint === 'overview') {
        if (payload?.cursor === undefined) {
          if (modes.overview === 'fail') throw bundleError('列表加载失败')
          return overviewFixture({ nextCursor: 'C1' })
        }
        if (modes.loadMore === 'fail') throw bundleError('续页加载失败')
        return overviewFixture({ nextCursor: undefined })
      }
      if (endpoint === 'searchItems') {
        if (modes.search === 'fail') throw bundleError('搜索加载失败')
        return { items: [], nextCursor: undefined }
      }
      if (endpoint === 'createTag') return { tag: { id: 't1', name: String(payload.name) } }
      if (endpoint === 'createFolder') return { folders: [{ name: String(payload.name).trim(), feedIds: [] }] }
      if (endpoint === 'removeFeed') {
        if (modes.removeFeed === 'fail') throw bundleError('退订失败：通道断了')
        return { removed: 1, items: 0 }
      }
      throw new Error('未预期的端点：' + endpoint)
    },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    newAbortController: () => new AbortController(),
  })
  return { store, clock, modes, calls }
}

test('N7 overview 首屏取数失败写 loadError：常驻、不弹通知，下一次成功清空', async () => {
  const { store, modes } = openDataStore({ overview: 'fail' })
  await store.load('overview')

  assert.equal(store.get().loadError, '列表加载失败', '取数失败必须写 loadError')
  assert.equal('error' in store.get(), false, '旧 error 字段已删除（动作失败改走通知）')
  assert.equal(store.get().notices.length, 0, 'N7：取数失败不许进通知队列')
  assert.equal(store.get().loading, false, '失败后必须结束加载态，不能一直转圈')

  modes.overview = 'ok'
  await store.load('overview')
  assert.equal(store.get().loadError, undefined, '下一次同类取数成功必须清空')
})

test('N7 overview 续页取数失败写 loadError：不进通知队列，续页成功清空', async () => {
  const { store, modes } = openDataStore()
  await store.load('overview')
  assert.equal(store.get().nextCursor, 'C1', '前置：首屏拿到了续页游标')

  modes.loadMore = 'fail'
  await store.loadMore()
  assert.equal(store.get().loadError, '续页加载失败', '续页失败同样写 loadError')
  assert.equal('error' in store.get(), false, '旧 error 字段已删除（动作失败改走通知）')
  assert.equal(store.get().notices.length, 0, 'N7：续页取数失败不许进通知队列')
  assert.equal(store.get().loadingMore, false, '失败后必须收掉「加载更多」的忙碌态')

  modes.loadMore = 'ok'
  await store.loadMore()
  assert.equal(store.get().loadError, undefined, '续页成功清空 loadError')
})

test('N7 搜索取数失败写 loadError：不进通知队列，搜索成功清空', async () => {
  const { store, modes } = openDataStore({ search: 'fail' })
  await store.load('overview')

  store.submitSearch({ text: '支付' })
  await flush()
  assert.equal(store.get().loadError, '搜索加载失败', '搜索失败写 loadError')
  assert.equal('error' in store.get(), false, '旧 error 字段已删除（动作失败改走通知）')
  assert.equal(store.get().notices.length, 0, 'N7：搜索取数失败不许进通知队列')
  assert.equal(store.get().loading, false, '失败后必须结束搜索的加载态')

  modes.search = 'ok'
  store.submitSearch({ text: '支付' })
  await flush()
  assert.equal(store.get().loadError, undefined, '搜索成功清空 loadError')
})

test('N7 无关动作成功不清 loadError（动作结果不是取数恢复）', async () => {
  const { store } = openDataStore({ overview: 'fail' })
  await store.load('overview')
  assert.equal(store.get().loadError, '列表加载失败', '前置：先有一次取数失败')

  // createTag 是纯动作成功、不触发任何取数：它必须只进通知队列，不动 loadError。
  // 旧 error 的教训正是「下一次成功动作」把加载失败抹掉（ADR-0012）；这里钉住切断后的语义。
  await store.createTag('工作')
  assert.equal(store.get().loadError, '列表加载失败', '无关动作成功不得清 loadError')
  assert.equal(store.get().notices.length, 1, '动作成功仍走通知队列')
  assert.equal(store.get().notices[0].level, 'success')
})


test('N7 动作尾巴上的成功重取会清 loadError（纯动作不回写页面才不清）', async () => {
  const { store, modes } = openDataStore({ overview: 'fail' })
  await store.load('overview')
  assert.equal(store.get().loadError, '列表加载失败', '前置：先有一次取数失败')

  // 创建文件夹成功后 actions 自己会 reload 一次 overview。这次重取同样是一次「同类取数」，
  // 且成功后页面内容已经换成新的 —— 旧红条「加载失败」就成了假话，必须清掉（2026-11-29 审查）。
  // 与纯动作（createTag）的区别在于有没有 overview 落地，而不是「谁发起」。
  modes.overview = 'ok'
  await store.createFolder('工作')
  assert.equal(store.get().loadError, undefined, '动作尾巴上的成功重取也是同类取数，必须清 loadError')
  assert.equal(store.get().notices.length, 1, '动作成功仍走通知队列')
  assert.equal(store.get().notices[0].level, 'success')
})

/* ── FR-03 04：动作失败发 error 通知，取数失败与通知互不串台 ───────────────────── */

test('N8 动作失败（退订失败）→ error 通知，loadError 保持不变', async () => {
  const { store, modes } = openDataStore({ overview: 'fail', removeFeed: 'fail' })
  await store.load('overview')
  assert.equal(store.get().loadError, '列表加载失败', '前置：页面上已有一条取数失败说明')
  const before = store.get().loadError

  await store.removeFeed('https://a.example/feed')

  assert.equal(store.get().notices.length, 1, '动作失败必须入通知队列')
  assert.equal(store.get().notices[0].level, 'error', '动作失败必须是 error 级（不是 info/success）')
  assert.equal(store.get().notices[0].message, '退订失败：通道断了', '文案原样搬运（D9）')
  assert.equal(store.get().loadError, before, '动作失败不得改写 loadError —— 两级通道互不污染')
  assert.equal('error' in store.get(), false, '旧 error 字段已删除（机器判据见 typecheck）')

  // 动作成功本身不碰 loadError；它的尾巴会重取，而这次 overview 仍失败 ⇒ 红条继续成立。
  // （成功重取会清的断言在 N7 的 createFolder 用例里，两条合起来钉住「按取数成败、不按动作成败」。）
  modes.removeFeed = 'ok'
  await store.removeFeed('https://a.example/feed')
  assert.equal(store.get().notices.at(-1).level, 'success', '退订成功照旧进 success 通知')
  assert.equal(store.get().loadError, before, '动作成功本身不改写 loadError；重取仍失败时红条继续为真')
})
