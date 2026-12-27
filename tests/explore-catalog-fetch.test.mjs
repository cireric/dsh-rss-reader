/**
 * R8b 02：路由目录取表 + 12 小时实例键缓存（spec §4.2 / §4.7 / §4.8、§7 B10–B12 / B19）。
 *
 * 钉 `createCatalogLoader` 这一层的**对外行为**：出网预算、失败分型、实例键缓存、实例隔离与日志。
 * 全程桩 fetch + 可注入时钟：不真出网、不 sleep。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { catalogUrl, createCatalogLoader } from '../lib/explore-catalog-fetch.js'

const BASE = 'https://hub.test'
const OTHER = 'https://other.test'
const TTL = 12 * 60 * 60 * 1000
const CATALOG_PATH = BASE + '/api/namespace'

/** 最小合法目录 JSON：满足真实 `projectCatalog` 的站点 / 路由形状。 */
function catalogBody(entries) {
  const raw = {}
  for (const [namespace, routeCount = 1] of entries) {
    const routes = {}
    for (let i = 0; i < routeCount; i += 1) {
      routes['r' + i] = { path: '/r' + i, name: '路由 ' + i }
    }
    raw[namespace] = { name: namespace, routes }
  }
  return JSON.stringify(raw)
}

/** 桩 fetch：按 URL 给回包，记录每次调用的 url / validators / limits。 */
function stubFetch(map) {
  const calls = []
  const impl = async (url, validators, limits) => {
    calls.push({ url, validators, limits })
    const outcome = map[url]
    if (outcome === undefined) return { kind: 'failed', reason: 'HTTP 500' }
    return outcome.kind === 'ok' ? { ...outcome, finalUrl: outcome.finalUrl ?? url } : outcome
  }
  impl.calls = calls
  return impl
}

/** 可注入时钟：不 sleep，直接推进毫秒。 */
function clock(start = 1_000_000) {
  let current = start
  return {
    now: () => current,
    advance: (ms) => { current += ms },
  }
}

test('catalogUrl：{base}/api/namespace 只有这一处拼法', () => {
  assert.equal(catalogUrl(BASE), 'https://hub.test/api/namespace')
})

test('首次拉表成功并建缓存：12h 内第二次零请求（桩件计数 1）', async () => {
  const fetchImpl = stubFetch({ [CATALOG_PATH]: { kind: 'ok', body: catalogBody([['github', 1]]) } })
  const time = clock()
  const loadCatalog = createCatalogLoader({ now: time.now })
  const first = await loadCatalog(BASE, { fetchImpl })

  assert.equal(first.kind, 'ok')
  assert.equal(first.catalog.sites, 1)
  assert.equal(first.catalog.total, 1)
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(fetchImpl.calls[0].url, 'https://hub.test/api/namespace')

  const second = await loadCatalog(BASE, { fetchImpl })
  assert.equal(second.catalog, first.catalog, '命中缓存返回同一份投影索引')
  assert.equal(fetchImpl.calls.length, 1, '12h 内第二次必须零请求')
})

test('缓存 12h 过期：12h-1 仍命中，12h+1 后重新出网', async () => {
  const fetchImpl = stubFetch({ [CATALOG_PATH]: { kind: 'ok', body: catalogBody([['github', 1]]) } })
  const time = clock()
  const loadCatalog = createCatalogLoader({ now: time.now })
  await loadCatalog(BASE, { fetchImpl })

  time.advance(TTL - 1)
  await loadCatalog(BASE, { fetchImpl })
  assert.equal(fetchImpl.calls.length, 1, '12h 内必须命中缓存')

  time.advance(2)
  await loadCatalog(BASE, { fetchImpl })
  assert.equal(fetchImpl.calls.length, 2, '过期后必须重新出网')
})

test('失败不缓存：拉表失败后下一次立刻重试（桩件计数 2）', async () => {
  const fetchImpl = stubFetch({ [CATALOG_PATH]: { kind: 'failed', reason: 'HTTP 503' } })
  const time = clock()
  const loadCatalog = createCatalogLoader({ now: time.now })
  const first = await loadCatalog(BASE, { fetchImpl })
  assert.deepEqual(first, { kind: 'failure', reason: 'HTTP 503' })

  const second = await loadCatalog(BASE, { fetchImpl })
  assert.equal(second.kind, 'failure')
  assert.equal(fetchImpl.calls.length, 2, '失败不进缓存：第二次必须再出网')
})

test('换实例按新实例拉表：旧实例投影不会被拿去拼新实例地址', async () => {
  const fetchImpl = stubFetch({
    [CATALOG_PATH]: { kind: 'ok', body: catalogBody([['alpha', 1]]) },
    [OTHER + '/api/namespace']: { kind: 'ok', body: catalogBody([['beta', 2]]) },
  })
  const time = clock()
  const loadCatalog = createCatalogLoader({ now: time.now })
  const first = await loadCatalog(BASE, { fetchImpl })
  const second = await loadCatalog(OTHER, { fetchImpl })

  assert.equal(first.catalog.sites, 1)
  assert.deepEqual(first.catalog.query({}).items.map((row) => row.namespace), ['alpha'])
  assert.equal(second.catalog.total, 2, '第二个实例必须拿到自己的表')
  assert.deepEqual(second.catalog.query({}).items.map((row) => row.namespace), ['beta', 'beta'])
  assert.deepEqual(
    fetchImpl.calls.map((call) => call.url),
    [CATALOG_PATH, OTHER + '/api/namespace'],
  )

  const back = await loadCatalog(BASE, { fetchImpl })
  assert.equal(back.catalog, first.catalog, '切回旧实例命中它自己那份缓存')
  assert.equal(fetchImpl.calls.length, 2, '来回切换不重复拉表')
})

test('缓存键是归一后的源站：尾斜杠 / 大小写写法命中同一份', async () => {
  const fetchImpl = stubFetch({ [CATALOG_PATH]: { kind: 'ok', body: catalogBody([['github', 1]]) } })
  const time = clock()
  const loadCatalog = createCatalogLoader({ now: time.now })
  await loadCatalog('https://HUB.test/', { fetchImpl })
  const again = await loadCatalog(BASE, { fetchImpl })

  assert.equal(again.kind, 'ok')
  assert.equal(fetchImpl.calls.length, 1, '同一源站的另一种写法必须命中同一份缓存')
  assert.equal(fetchImpl.calls[0].url, CATALOG_PATH, '请求地址也必须用归一后的源站')
})

test('未配置实例：零请求 + 可读原因', async () => {
  const fetchImpl = stubFetch({})
  const time = clock()
  const loadCatalog = createCatalogLoader({ now: time.now })
  for (const base of ['', '   ']) {
    const result = await loadCatalog(base, { fetchImpl })
    assert.deepEqual(result, { kind: 'failure', reason: '未配置 RSSHub 实例地址' })
  }
  assert.equal(fetchImpl.calls.length, 0, '未配置必须零请求')
})

test('实例地址非法：零请求 + 可读原因', async () => {
  const fetchImpl = stubFetch({})
  const loadCatalog = createCatalogLoader()
  const result = await loadCatalog('https://hub.test/api', { fetchImpl })

  assert.equal(result.kind, 'failure')
  assert.match(result.reason, /不合法/)
  assert.equal(fetchImpl.calls.length, 0, '非法地址必须零请求')
})

test('304 当失败：不静默当成空目录', async () => {
  const fetchImpl = stubFetch({ [CATALOG_PATH]: { kind: 'not-modified' } })
  const loadCatalog = createCatalogLoader()
  const result = await loadCatalog(BASE, { fetchImpl })

  assert.equal(result.kind, 'failure')
  assert.match(result.reason, /304/)
})

test('非 JSON 与顶层形状非法各有可读原因，且都不缓存', async () => {
  const loadCatalog = createCatalogLoader()
  const notJson = stubFetch({ [CATALOG_PATH]: { kind: 'ok', body: '<html>502 Bad Gateway</html>' } })
  const first = await loadCatalog(BASE, { fetchImpl: notJson })
  assert.deepEqual(first, { kind: 'failure', reason: '响应不是路由表 JSON' })

  const shape = stubFetch({ [CATALOG_PATH]: { kind: 'ok', body: '[]' } })
  const second = await loadCatalog(BASE, { fetchImpl: shape })
  assert.equal(second.kind, 'failure')
  assert.match(second.reason, /不是对象/)

  const again = await loadCatalog(BASE, { fetchImpl: shape })
  assert.equal(again.kind, 'failure')
  assert.equal(shape.calls.length, 2, '形状非法也不缓存：下一次必须重新出网')
})

test('私网实例被拒：原因指向内网地址，不是实例故障', async () => {
  const time = clock()
  const loadCatalog = createCatalogLoader({ now: time.now })
  // 不注入桩 fetch：走真实 fetchFeed 的地址策略。私网在 DNS / 连接之前就被 blockedReason 拒掉，
  // 不会真的发出网络请求 —— 这正是「出网不带 trustedTarget」的端到端判据。
  const result = await loadCatalog('http://127.0.0.1:1200')

  assert.equal(result.kind, 'failure')
  assert.match(result.reason, /内网地址/, '必须说清是内网地址被拒')
  assert.doesNotMatch(result.reason, /实例故障/)
})

test('出网只带 60s / 16MiB 专用预算，不带 trustedTarget', async () => {
  const fetchImpl = stubFetch({ [CATALOG_PATH]: { kind: 'ok', body: '{}' } })
  const loadCatalog = createCatalogLoader()
  await loadCatalog(BASE, { fetchImpl })

  assert.deepEqual(fetchImpl.calls[0].limits, { timeoutMs: 60_000, maxBytes: 16 * 1024 * 1024 })
  assert.equal('trustedTarget' in fetchImpl.calls[0].limits, false, '目录拉取不是可信目标')
  assert.deepEqual(fetchImpl.calls[0].validators, {}, '拉表不带条件头（否则会拿到 304）')
})

test('日志：成功一行带站数 / 路由数，失败一行带原因', async () => {
  const messages = []
  const log = (message) => messages.push(message)
  const fetchImpl = stubFetch({ [CATALOG_PATH]: { kind: 'ok', body: catalogBody([['github', 2], ['bilibili', 3]]) } })
  const loader = createCatalogLoader()

  await loader(BASE, { fetchImpl, log })
  assert.deepEqual(messages, ['探索：拉取 https://hub.test 路由表 → 2 站 / 5 路由'])

  const cached = await loader(BASE, { fetchImpl, log })
  assert.equal(cached.kind, 'ok')
  assert.equal(messages.length, 1, '命中缓存不重复记「拉取」')

  // 失败分支用独立新实例触发，无需进程级清缓存后门。
  const failingLoader = createCatalogLoader()
  const failing = stubFetch({ [CATALOG_PATH]: { kind: 'failed', reason: 'HTTP 503' } })
  await failingLoader(BASE, { fetchImpl: failing, log })
  assert.deepEqual(messages.slice(1), ['探索：拉取路由表失败（HTTP 503）'])
})

test('实例隔离：两个独立 createCatalogLoader 互不共享缓存', async () => {
  const fetchImpl = stubFetch({ [CATALOG_PATH]: { kind: 'ok', body: catalogBody([['github', 1]]) } })
  const firstLoader = createCatalogLoader()
  const secondLoader = createCatalogLoader()

  await firstLoader(BASE, { fetchImpl })
  await secondLoader(BASE, { fetchImpl })
  assert.equal(fetchImpl.calls.length, 2, '独立加载器实例不得共享缓存')
})
