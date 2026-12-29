/**
 * 取数韧性（.scratch/reader-load-resilience 票 02）的 store 层验收。
 *
 * 只用既有的 store 依赖接缝（ReaderStoreDeps.rpc / setTimeout / clearTimeout）驱动真实构建产物，
 * 断言从外部看得见的调用序列与状态，不碰内部实现。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadClientModule } from './helpers/client-channel.mjs'
import { overviewStub } from './helpers/overview-fixture.mjs'

const ITEM = {
  id: 'a1', feedId: 'f1', feedTitle: '源一', title: '条目 A',
  link: 'https://example.com/a', starred: false, fetchedAt: '2026-12-01T00:00:00.000Z',
}

function fakeTimers() {
  let seq = 0
  const jobs = new Map()
  return {
    setTimeout(handler, ms) { seq += 1; jobs.set(seq, { handler, ms }); return seq },
    clearTimeout(handle) { jobs.delete(handle) },
    due() { return [...jobs.values()].map((job) => job.ms) },
    count() { return jobs.size },
    runNext() {
      const next = [...jobs.entries()][0]
      if (next === undefined) return false
      const [id, job] = next
      jobs.delete(id)
      job.handler()
      return true
    },
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

/** 造一个 store：overview 的应答由 `overview` 回调决定（返回 overview 对象或抛出）。 */
async function makeStore({ overview }) {
  const { exports } = loadClientModule({ AbortController })
  const timers = fakeTimers()
  const calls = []
  const rpc = async (endpoint, payload) => {
    calls.push([endpoint, payload])
    if (endpoint === 'overview') return overview(calls)
    if (endpoint === 'refresh') return overview(calls)
    if (endpoint === 'viewPreferences') return { preferences: undefined }
    if (endpoint === 'duplicateHints') return { hints: [] }
    throw new Error('桩未实现端点 ' + endpoint)
  }
  const store = exports.createReaderStore({
    rpc,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })
  return { store, timers, calls, exports }
}

const overviewCalls = (calls) => calls.filter(([endpoint]) => endpoint === 'overview').length

test('票02：传输失败按 0.5s / 1s / 2s 退避重试，重试成功即落地且不写 loadError', async () => {
  let fail = 2
  const { store, timers, calls, exports } = await makeStore({
    overview: () => {
      if (fail > 0) { fail -= 1; throw new exports.TransportError('Failed to fetch') }
      return overviewStub({ items: [ITEM] })
    },
  })
  const pending = store.load('overview')
  await flush()
  assert.equal(overviewCalls(calls), 1, '第 1 次尝试已发出')
  assert.deepEqual(timers.due(), [500], '首次失败后等 500ms')
  assert.equal(store.get().loading, true, '重试期间保持加载态')
  assert.equal(store.get().loadError, undefined, '重试期间不闪红条')

  timers.runNext()
  await flush()
  assert.equal(overviewCalls(calls), 2)
  assert.deepEqual(timers.due(), [1000], '第二次失败后等 1000ms')

  timers.runNext()
  await pending
  await flush()
  assert.equal(overviewCalls(calls), 3, '第三次成功，共 3 次尝试')
  assert.deepEqual(store.get().items.map((entry) => entry.id), ['a1'], '成功后快照落地')
  assert.equal(store.get().loadError, undefined)
  assert.equal(store.get().loading, false)
  assert.equal(timers.count(), 0, '成功后不留定时器')
})

test('票02：重试耗尽（4 次尝试）后写一次失败，间隔恰为 500/1000/2000', async () => {
  const { store, timers, calls, exports } = await makeStore({
    overview: () => { throw new exports.TransportError('Failed to fetch') },
  })
  const pending = store.load('overview')
  await flush()
  assert.deepEqual(timers.due(), [500])
  timers.runNext()
  await flush()
  assert.deepEqual(timers.due(), [1000])
  timers.runNext()
  await flush()
  assert.deepEqual(timers.due(), [2000])
  timers.runNext()
  await pending
  await flush()
  assert.equal(overviewCalls(calls), 4, '首次 + 3 次重试 = 4 次尝试，不再多')
  assert.equal(store.get().loadError, '无法连接 DSH 宿主（可能正在重启），已自动重试 3 次',
    '耗尽后进入 loadError 的是可读文案（票 03）')
  assert.equal(store.get().loading, false)
  assert.equal(timers.count(), 0)
})

test('票02：HTTP 5xx 可重试，HTTP 4xx 与 RpcError 不重试', async () => {
  // 错误类必须来自**同一个** bundle 实例：跨 vm 载入两遍会拿到两套类，instanceof 自然为假。
  const http5xx = await makeStore({ overview: () => { throw new http5xx.exports.HttpError(502) } })
  void http5xx.store.load('overview')
  await flush()
  assert.equal(overviewCalls(http5xx.calls), 1)
  assert.deepEqual(http5xx.timers.due(), [500], '5xx 要排重试')

  const http4xx = await makeStore({ overview: () => { throw new http4xx.exports.HttpError(401) } })
  await http4xx.store.load('overview')
  await flush()
  assert.equal(overviewCalls(http4xx.calls), 1, '4xx 只尝试一次')
  assert.equal(http4xx.timers.count(), 0, '4xx 不排重试')
  assert.equal(http4xx.store.get().loadError, 'HTTP 401')

  const domain = await makeStore({
    overview: () => { throw new domain.exports.RpcError('internal', '概览加载失败', {}) },
  })
  await domain.store.load('overview')
  await flush()
  assert.equal(overviewCalls(domain.calls), 1, 'RpcError 是宿主业务答复，只尝试一次')
  assert.equal(domain.timers.count(), 0)
  assert.equal(domain.store.get().loadError, 'internal: 概览加载失败', '业务错误文案逐字不变')
})

test('票02：写端点传输失败不重试（重试只属于列表取数）', async () => {
  const { exports } = loadClientModule({ AbortController })
  const timers = fakeTimers()
  const calls = []
  const rpc = async (endpoint) => {
    calls.push(endpoint)
    if (endpoint === 'overview') return overviewStub({ items: [ITEM] })
    if (endpoint === 'viewPreferences') return { preferences: undefined }
    if (endpoint === 'duplicateHints') return { hints: [] }
    if (endpoint === 'markRead') throw new exports.TransportError('Failed to fetch')
    throw new Error('桩未实现端点 ' + endpoint)
  }
  const store = exports.createReaderStore({
    rpc, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
  })
  await store.load('overview')
  await store.markRead('a1')
  await flush()
  assert.equal(calls.filter((endpoint) => endpoint === 'markRead').length, 1, '写端点失败只发一次')
  // 失败通知自带 10s 定时器；重试定时器只有 0.5s / 1s / 2s 这三档。
  assert.deepEqual(timers.due().filter((ms) => ms < 5000), [], '写端点不排重试定时器')
})

test('票02：新一轮取数让未到期的重试等待作废（不再发旧请求）', async () => {
  let overviews = 0
  const { store, timers, calls, exports } = await makeStore({
    overview: () => {
      overviews += 1
      if (overviews === 1) throw new exports.TransportError('Failed to fetch')
      return overviewStub({ items: [ITEM] })
    },
  })
  const first = store.load('overview')
  await flush()
  assert.equal(overviewCalls(calls), 1)
  assert.equal(timers.count(), 1, '旧的退避等待在挂')

  // 新一轮取数：旧的那次等待必须当场作废。
  const second = store.load('overview')
  await second
  await first
  await flush()
  assert.equal(timers.count(), 0, '旧等待已被取消')
  assert.equal(overviewCalls(calls), 2, '旧的失败重试不得再补一发')
  assert.deepEqual(store.get().items.map((entry) => entry.id), ['a1'])
  assert.equal(store.get().loadError, undefined)
})

test('票02：signal 中止后重试等待被取消、且不写 loadError、不再发请求', async () => {
  let now = 0
  const { store, timers, calls, exports } = await makeStore({
    overview: () => { now += 1; throw new exports.TransportError('Failed to fetch') },
  })
  const controller = new AbortController()
  const pending = store.load('overview', { signal: controller.signal })
  await flush()
  assert.equal(overviewCalls(calls), 1)
  assert.equal(timers.count(), 1, '退避等待在挂')
  controller.abort()
  await pending
  await flush()
  assert.equal(timers.count(), 0, '中止即取消等待，不留定时器')
  assert.equal(now, 1, '中止后不再重试')
  assert.equal(store.get().loadError, undefined, '中止不是失败')
})

test('票04：新一轮 refresh 中止上一条在飞 refresh；overview 不中止；cancelRefresh 中止当前', async () => {
  const { exports } = loadClientModule({ AbortController })
  const timers = fakeTimers()
  const signals = []
  const rpc = async (endpoint, payload, signal) => {
    if (endpoint === 'overview') return overviewStub({ items: [ITEM] })
    if (endpoint === 'viewPreferences') return { preferences: undefined }
    if (endpoint === 'duplicateHints') return { hints: [] }
    if (endpoint === 'refresh') {
      signals.push(signal)
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new exports.TransportError('Failed to fetch')), { once: true })
      })
    }
    throw new Error('桩未实现端点 ' + endpoint)
  }
  const store = exports.createReaderStore({
    rpc, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
  })

  const first = store.load('refresh')
  await flush()
  assert.equal(signals.length, 1, 'refresh 请求已发出')
  assert.ok(signals[0] !== undefined, 'refresh 必须带上取消信号（rpc 第三参）')
  assert.equal(signals[0].aborted, false)

  await store.load('overview')
  assert.equal(signals[0].aborted, false, 'overview 不得中止在飞 refresh')

  const second = store.load('refresh')
  await flush()
  assert.equal(signals[0].aborted, true, '新一轮 refresh 必须中止旧的那条')
  await first
  assert.equal(signals.length, 2)
  assert.equal(signals[1].aborted, false)

  store.cancelRefresh()
  await second
  await flush()
  assert.equal(signals[1].aborted, true, 'cancelRefresh 中止当前在飞的 refresh')
  assert.equal(store.get().loadError, undefined, '中止不是失败：不写红条')
  assert.equal(store.get().loading, false, '中止后不留在加载态')
})
