/**
 * 取数韧性（.scratch/reader-load-resilience）的 DOM 层验收。
 *
 * 走真实 React + jsdom，只桩 `rpc`（ReaderStoreDeps.rpc 既有接缝，见 helpers/dom-harness）。
 * 这里钉的是面板挂载顺序与界面可见结果，不钉内部实现。
 */
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { cleanupAllDom, domSkip, mountReaderDom } from './helpers/dom-harness.mjs'

const skip = domSkip
afterEach(cleanupAllDom)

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

function item(overrides = {}) {
  return {
    id: 'a1', feedId: 'f1', feedTitle: '源一', title: '条目 A',
    link: 'https://example.com/a', starred: false,
    fetchedAt: '2026-12-01T00:00:00.000Z', ...overrides,
  }
}

function overviewOf(items) {
  const unread = items.filter((entry) => entry.readAt === undefined).length
  return {
    feeds: [{ id: 'f1', title: '源一' }], items, folders: [], tags: [],
    unread, perFeedUnread: { f1: unread }, refreshed: false,
  }
}

/** 可手动推进的定时器（重试间隔走 store 的 deps.setTimeout 接缝）。 */
function fakeTimers() {
  let seq = 0
  const jobs = new Map()
  return {
    setTimeout(handler, ms) { seq += 1; jobs.set(seq, { handler, ms }); return seq },
    clearTimeout(handle) { jobs.delete(handle) },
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

/** 起一个只桩 rpc 的完整阅读器面板；`overview` / `refresh` 省略时立即成功返回同一份 overview。 */
async function mountPanel({ items = [item()], overview, refresh, timers } = {}) {
  const rpc = async (endpoint, payload, ctx) => {
    if (endpoint === 'overview') return overview === undefined ? overviewOf(items) : overview(ctx, payload)
    if (endpoint === 'refresh') return refresh === undefined ? overviewOf(items) : refresh(ctx, payload)
    if (endpoint === 'settings') return { settings: { effective: { ...TUNABLE_DEFAULTS }, defaults: { ...TUNABLE_DEFAULTS } } }
    if (endpoint === 'rsshubSettings') return { rsshub: { instances: [], hiddenNamespaces: [], hideNsfw: true } }
    if (endpoint === 'translateInfo') return { available: false, reason: 'no-model' }
    if (endpoint === 'viewPreferences') return { preferences: undefined }
    if (endpoint === 'duplicateHints') return { hints: [] }
    throw new Error('桩未实现端点 ' + endpoint)
  }
  return mountReaderDom({
    tag: 'reader-load-resilience',
    rpc,
    initialAllowPending: true,
    deps: timers === undefined ? {} : { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
  })
}

test('票01：打开面板先发 overview 出快照，再在后台发 refresh；refresh 挂起时条目已可见', skip, async () => {
  let releaseRefresh
  const refreshGate = new Promise((resolve) => { releaseRefresh = resolve })
  let refreshStarted
  const started = new Promise((resolve) => { refreshStarted = resolve })
  const items = [item({ id: 'a1', title: '快照条目' })]
  const h = await mountPanel({
    items,
    refresh: async () => { refreshStarted(); await refreshGate; return overviewOf(items) },
  })
  try {
    await started
    await h.waitFor(() => h.$('[data-rss-row="a1"]') !== null, { label: '快照条目上屏' })
    const sequence = h.requests.map((entry) => entry.endpoint)
    assert.ok(sequence.indexOf('overview') >= 0, '必须发过 overview（实际：' + sequence.join(',') + '）')
    assert.ok(sequence.indexOf('overview') < sequence.indexOf('refresh'),
      'overview 必须先于 refresh（实际：' + sequence.join(',') + '）')
    assert.equal(h.requests.filter((entry) => entry.endpoint === 'overview').length, 1,
      '挂载阶段只发一次 overview')
    assert.match(h.$('[data-rss-row="a1"]').textContent, /快照条目/, 'refresh 还在飞时条目必须已可见')
    assert.equal(h.$('[data-rss-load-error]'), null, 'refresh 在飞时不许出现取数失败红条')
    releaseRefresh()
    await h.settle()
  } finally {
    releaseRefresh?.()
  }
})

test('票01：后台 refresh 不进加载态（不显示刷新中、不禁用刷新按钮）', skip, async () => {
  let releaseRefresh
  const refreshGate = new Promise((resolve) => { releaseRefresh = resolve })
  let refreshStarted
  const started = new Promise((resolve) => { refreshStarted = resolve })
  const items = [item()]
  const h = await mountPanel({
    items,
    refresh: async () => { refreshStarted(); await refreshGate; return overviewOf(items) },
  })
  try {
    await started
    const button = h.$('[data-rss-refresh]')
    assert.ok(button, '顶栏刷新按钮必须存在')
    assert.equal(button.disabled, false, '后台刷新不得禁用刷新按钮')
    assert.equal(button.textContent.trim(), '刷新', '后台刷新不得把按钮画成「刷新中…」')
    assert.equal(h.store.get().loading, false, '后台刷新不得进入加载态')
    releaseRefresh()
    await h.settle()
  } finally {
    releaseRefresh?.()
  }
})

test('票01：手动点「刷新」仍然进入加载态并触发一次 refresh', skip, async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let holds = 0
  const items = [item()]
  const h = await mountPanel({
    items,
    refresh: async () => {
      holds += 1
      if (holds > 1) await gate // 第 1 次是挂载后台刷新，第 2 次是手动点按钮
      return overviewOf(items)
    },
  })
  try {
    await h.settle()
    const button = h.$('[data-rss-refresh]')
    button.click()
    await h.waitFor(() => h.store.get().loading === true, { label: '手动刷新进入加载态' })
    assert.equal(h.$('[data-rss-refresh]').disabled, true, '加载态下刷新按钮必须禁用')
    assert.equal(h.requests.filter((entry) => entry.endpoint === 'refresh').length, 2,
      '挂载一次 + 点击一次')
    release()
    await h.settle()
    assert.equal(h.store.get().loading, false, '放行后回到空闲')
  } finally {
    release?.()
  }
})

/** 把当前已经排上的退避定时器逐个跑完（每跑一步都让出任务，让异步回包落地）。 */
async function drainTimers(h, timers) {
  for (let step = 0; step < 20; step += 1) {
    await h.settle({ allowPending: true })
    if (!timers.runNext()) break
  }
}

test('票03：传输失败耗尽后的红条为可读中文 + 重试按钮；点它只重取 overview 并清错', skip, async () => {
  const timers = fakeTimers()
  let down = true
  const items = [item({ id: 'a1', title: '回来了' })]
  const h = await mountPanel({
    items, timers,
    overview: (ctx) => {
      if (down) throw new ctx.TransportError('Failed to fetch')
      return overviewOf(items)
    },
    refresh: (ctx) => {
      if (down) throw new ctx.TransportError('Failed to fetch')
      return overviewOf(items)
    },
  })
  try {
    await drainTimers(h, timers)
    await h.waitFor(() => h.$('[data-rss-load-error]') !== null, { label: '失败红条上屏' })
    assert.equal(h.$('[data-rss-load-error]').textContent,
      '无法连接 DSH 宿主（可能正在重启），已自动重试 3 次', '传输失败耗尽后的文案必须可读')
    const retry = h.$('[data-rss-load-retry]')
    assert.ok(retry !== null, '红条必须带手动重试入口')
    assert.equal(retry.textContent.trim(), '重试')

    const before = {
      overview: h.requests.filter((entry) => entry.endpoint === 'overview').length,
      refresh: h.requests.filter((entry) => entry.endpoint === 'refresh').length,
    }
    down = false
    retry.click()
    await h.settle()
    assert.equal(h.requests.filter((entry) => entry.endpoint === 'overview').length, before.overview + 1,
      '点「重试」只重取一次 overview')
    assert.equal(h.requests.filter((entry) => entry.endpoint === 'refresh').length, before.refresh,
      '点「重试」不触发网络抓取')
    assert.equal(h.$('[data-rss-load-error]'), null, '重取成功后红条清除')
    assert.match(h.$('[data-rss-row="a1"]')?.textContent ?? '', /回来了/, '重取成功后条目上屏')
  } finally {
    await h.cleanup?.()
  }
})

test('票03：非传输失败（RpcError）的红条文案逐字不变，同样带重试按钮', skip, async () => {
  const h = await mountPanel({
    overview: (ctx) => ctx.fail({ code: 'internal', message: '概览加载失败' }),
    refresh: (ctx) => ctx.fail({ code: 'internal', message: '概览加载失败' }),
  })
  try {
    await h.waitFor(() => h.$('[data-rss-load-error]') !== null, { label: '失败红条上屏' })
    assert.equal(h.$('[data-rss-load-error]').textContent, 'internal: 概览加载失败', '业务错误原文逐字不变')
    assert.ok(h.$('[data-rss-load-retry]') !== null, '红条必须带手动重试入口')
  } finally {
    await h.cleanup?.()
  }
})

test('票04：面板卸载中止在飞的面板级 refresh', skip, async () => {
  let seen
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  const h = await mountPanel({
    refresh: (ctx) => {
      seen = ctx.signal
      startedResolve()
      // 响应挂在服务端：由中止决定这条请求的结局（模拟真实 fetch 被 abort）。
      return new Promise((_resolve, reject) => {
        ctx.signal?.addEventListener('abort', () => reject(new ctx.TransportError('Failed to fetch')), { once: true })
      })
    },
  })
  await started
  assert.ok(seen !== undefined, 'refresh 必须带取消信号（rpc 第三参）')
  assert.equal(seen.aborted, false)
  await h.unmount()
  assert.equal(seen.aborted, true, '面板卸载必须中止在飞的面板级 refresh')
})

test('票04：面板卸载中止手动点出的在飞刷新（不靠挂载 controller）', skip, async () => {
  const signals = []
  let hang = false
  const items = [item()]
  const h = await mountPanel({
    items,
    refresh: (ctx) => {
      signals.push(ctx.signal)
      if (!hang) return overviewOf(items)
      return new Promise((_resolve, reject) => {
        ctx.signal?.addEventListener('abort', () => reject(new ctx.TransportError('Failed to fetch')), { once: true })
      })
    },
  })
  await h.settle()
  hang = true
  h.$('[data-rss-refresh]').click()
  await h.waitFor(() => h.store.get().loading === true, { label: '手动刷新进入加载态' })
  const manual = signals.at(-1)
  assert.ok(manual !== undefined)
  assert.equal(manual.aborted, false)
  await h.unmount()
  assert.equal(manual.aborted, true, '面板卸载必须中止手动点出的在飞刷新')
})

test('票05：后台刷新在飞时，失败源的逐行刷新按钮禁用（A13 对后台轮同样成立）', skip, async () => {
  let releaseRefresh
  const refreshGate = new Promise((resolve) => { releaseRefresh = resolve })
  let startedRefresh
  const refreshStarted = new Promise((resolve) => { startedRefresh = resolve })
  const items = [item()]
  const feeds = [{ id: 'f1', title: '源一', lastFailure: 'HTTP 502', failureCount: 2 }]
  const overview = () => ({ feeds, items, folders: [], tags: [], unread: 1, perFeedUnread: { f1: 1 }, refreshed: false })
  const h = await mountPanel({
    overview: () => overview(),
    refresh: async () => { startedRefresh(); await refreshGate; return overview() },
  })
  try {
    await refreshStarted
    const button = h.$('[data-rss-feed-refresh="f1"]')
    assert.ok(button !== null, '失败源行必须带逐行刷新按钮')
    assert.equal(h.store.get().loading, false, '前置：后台轮不置加载态')
    assert.equal(button.disabled, true, '后台全量轮在飞 ⇒ 逐行刷新按钮禁用（不能点成一次「并入在途」的空操作）')
    assert.equal(h.$('[data-rss-refresh]').disabled, false, '顶栏刷新按钮仍可用（后台轮不抢按钮）')
    releaseRefresh()
    await h.settle()
    assert.equal(h.$('[data-rss-feed-refresh="f1"]').disabled, false, '后台轮结束后逐行刷新恢复可点')
  } finally {
    releaseRefresh?.()
  }
})
