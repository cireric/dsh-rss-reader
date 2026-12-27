/**
 * R15 08：精选源包在**真实客户端 store** 上的接线（spec §4.3.1 / §6 A13）。
 *
 * 为什么单独一份：宿主侧的归一化 / 落盘判据在 source-pack.test.mjs；这一层钉的是
 * 「打开视图取清单、搜索与分类、加源先校验、失败仍可保存并保留原因、删除只动清单」这些
 * 客户端行为 —— 它们住在 src/client/source-pack-actions.ts，只有驱动构建产物才看得见。
 *
 * 桩件沿用 client-channel.mjs（与 nav-selection 等同一条装配），不另造一套 React / fetch。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadClientModule } from './helpers/client-channel.mjs'
import { captureLongTimers } from './helpers/timer-capture.mjs'

const SEED = [
  { url: 'https://a.example/feed', title: '源 A', category: '科技', addedAt: '2026-10-10T00:00:00.000Z' },
  { url: 'https://b.example/feed', title: '源 B', category: '播客', addedAt: '2026-10-10T00:00:00.000Z' },
]

async function waitFor(check, label) {
  for (let i = 0; i < 100; i += 1) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('等待超时：' + label)
}

function makeStore(options = {}) {
  const calls = []
  const snapshot = { entries: options.entries ?? SEED, seed: { collectedAt: '2026-10-10', count: 79 } }
  // 取数失败 / 保存失败按用例注入；可变是为了验证「同类取数下一次成功清空 loadError」。
  let sourcePackError = options.sourcePackError
  // URL 是浏览器必有的全局（isHttpUrl 用它判协议）；沙箱缺了会把合法地址误判成非法。
  const longTimers = captureLongTimers()
  const { exports } = loadClientModule({ AbortController, setTimeout: longTimers.setTimeout, clearTimeout: longTimers.clearTimeout, URL })
  const store = exports.createReaderStore({
    rpc: async (endpoint, payload) => {
      calls.push([endpoint, payload])
      if (endpoint === 'sourcePack') {
        if (sourcePackError !== undefined) throw new Error(sourcePackError)
        return { sourcePack: snapshot }
      }
      if (endpoint === 'saveSourcePack') {
        if (options.saveError !== undefined) throw new Error(options.saveError)
        return {
          sourcePack: { entries: payload.entries, seed: snapshot.seed },
          dropped: 0,
          restored: options.restored ?? 0,
        }
      }
      if (endpoint === 'discoverFeeds') {
        if (payload.url === 'https://good.example/feed') {
          return {
            url: payload.url,
            candidates: [{ url: payload.url, title: '好源', format: 'rss2', itemCount: 12, source: 'page' }],
            warnings: [],
          }
        }
        // 失败样本：页面与实例都没解析出 feed（客户端只负责如实显示原因）。
        return { url: payload.url, candidates: [], warnings: [{ reason: 'HTTP 404' }] }
      }
      return { changed: 1, unread: 0 }
    },
  })
  return {
    store, calls, snapshot,
    setSourcePackError: (message) => { sourcePackError = message },
  }
}

test('打开精选源：取回清单与种子元信息；搜索 / 分类是视图状态，删除走 saveSourcePack', async () => {
  const { store, calls, snapshot } = makeStore()
  store.openSourcePack()
  assert.equal(store.get().view, 'sourcePack')
  await waitFor(() => store.get().sourcePack?.loading === false, 'sourcePack 回包')

  const state = store.get().sourcePack
  assert.equal(state.entries.length, 2)
  assert.deepEqual(state.seed, snapshot.seed)

  store.setSourcePackQuery('源 A')
  assert.equal(store.get().sourcePack.q, '源 A')
  store.setSourcePackCategory('播客')
  assert.equal(store.get().sourcePack.category, '播客')

  await store.removeSourcePackEntry(SEED[0].url)
  const save = calls.findLast(([endpoint]) => endpoint === 'saveSourcePack')
  assert.deepEqual(save[1].entries.map((entry) => entry.url), [SEED[1].url], '删除只改清单，不发 removeFeed')
  assert.equal(store.get().sourcePack.entries.length, 1)

  assert.equal(store.get().notices.at(-1)?.level, 'success', '删除成功走 success 通知')
  assert.equal(store.get().notices.at(-1)?.message, '已删除', '文案原样搬运（D9）')

  store.closeSourcePack()
  assert.equal(store.get().view, 'list')
})

test('加源：先抓一次解析；失败仍可「仍然保存」，条目带「未验证：原因」备注', async () => {
  const { store, calls } = makeStore()
  store.openSourcePack()
  await waitFor(() => store.get().sourcePack?.loading === false, 'sourcePack 回包')

  store.openSourcePackForm()
  store.setSourcePackDraft({ url: 'https://bad.example/feed' })
  await store.probeSourcePackUrl()
  const probed = store.get().sourcePack
  assert.equal(probed.probe.ok, false)
  assert.equal(probed.probe.reason, 'HTTP 404')
  assert.equal(calls.filter(([endpoint]) => endpoint === 'discoverFeeds').length, 1,
    '抓取校验只调宿主 discoverFeeds（客户端不直连目标站）')

  await store.saveSourcePackDraft(true)
  const save = calls.findLast(([endpoint]) => endpoint === 'saveSourcePack')
  const added = save[1].entries.at(-1)
  assert.equal(added.url, 'https://bad.example/feed')
  assert.match(added.note ?? '', /未验证：HTTP 404/, '未验证原因必须留在清单里')
  assert.equal(store.get().sourcePack.formOpen, false, '保存成功后收起表单')
  assert.equal(store.get().notices.at(-1)?.level, 'success', '源包保存成功走 success 通知（N10）')
  assert.equal(store.get().notices.at(-1)?.message, '已添加 ✓', '文案原样搬运（D9）')
  assert.equal('notice' in store.get().sourcePack, false, 'SourcePackState.notice 已删除')

  // 成功路径：标题从解析结果预填，格式（wire 形状没有独立字段）与「已验证」一起写进 note。
  store.openSourcePackForm()
  store.setSourcePackDraft({ url: 'https://good.example/feed' })
  await store.probeSourcePackUrl()
  assert.equal(store.get().sourcePack.probe.ok, true)
  assert.equal(store.get().sourcePack.draft.title, '好源', '解析出的标题要预填')
  await store.saveSourcePackDraft()
  const savedGood = calls.findLast(([endpoint]) => endpoint === 'saveSourcePack')[1].entries.at(-1)
  assert.equal(savedGood.title, '好源')
  assert.match(savedGood.note ?? '', /已验证：rss2/)
})

test('编辑：改分类与备注走 saveSourcePack 整份替换，只动被编辑的那一条且只落盘一次（spec §4.3.1）', async () => {
  const { store, calls } = makeStore()
  store.openSourcePack()
  await waitFor(() => store.get().sourcePack?.loading === false, 'sourcePack 回包')

  store.openSourcePackEditor(SEED[0].url)
  const draft = store.get().sourcePack.editing
  assert.equal(draft?.url, SEED[0].url, '编辑态必须定位到被点的那一条')
  assert.equal(draft?.category, '科技', '草稿回填当前分类')
  assert.equal(draft?.note, '', '没有备注时草稿是空串（不是编造内容）')

  store.setSourcePackEditDraft({ category: '  科学  ', note: '每周更新' })
  await store.saveSourcePackEdit()

  const saves = calls.filter(([endpoint]) => endpoint === 'saveSourcePack')
  assert.equal(saves.length, 1, '编辑只允许一次整份替换落盘')
  const entries = saves[0][1].entries
  assert.deepEqual(entries.map((entry) => entry.url), SEED.map((entry) => entry.url), '条目集合与顺序不变')
  assert.equal(entries[0].category, '科学', '分类被 trim 后保存')
  assert.equal(entries[0].note, '每周更新', '备注被保存')
  assert.equal(entries[0].title, '源 A', '编辑分类 / 备注不许抹掉标题')
  assert.equal(entries[0].addedAt, SEED[0].addedAt, 'addedAt 是条目的历史事实，编辑不许重写')
  assert.deepEqual(entries[1], SEED[1], '其它条目原样带上、一个字段都不动')

  const after = store.get().sourcePack
  assert.equal(after.saving, false)
  assert.equal(after.editing, undefined, '保存成功后退出编辑态')
  assert.equal(store.get().notices.at(-1)?.level, 'success')
  assert.equal(store.get().notices.at(-1)?.message, '已保存 ✓', '文案原样搬运（D9）')

  // 清空 = 用户主动去掉这两个字段：键不落盘（不是空串）。
  store.openSourcePackEditor(SEED[0].url)
  store.setSourcePackEditDraft({ category: '', note: '' })
  await store.saveSourcePackEdit()
  const cleared = calls.filter(([endpoint]) => endpoint === 'saveSourcePack').at(-1)[1].entries[0]
  assert.equal('category' in cleared, false, '清空分类 ⇒ 键不出现')
  assert.equal('note' in cleared, false, '清空备注 ⇒ 键不出现')
})

test('N10 源包清单取数失败：loadError 常驻、不弹通知；同类取数成功清空', async () => {
  const h = makeStore({ sourcePackError: '清单读取失败' })
  h.store.openSourcePack()
  await waitFor(() => h.store.get().sourcePack?.loading === false, '失败回包')

  assert.match(h.store.get().sourcePack.loadError ?? '', /清单读取失败/, '取数失败写常驻 loadError')
  assert.equal('error' in h.store.get().sourcePack, false, 'SourcePackState.error 已删除')
  assert.equal(h.store.get().notices.length, 0, '取数失败不弹通知（ADR-0012 两级划分）')
  assert.equal(h.store.get().sourcePack.entries.length, 0, '失败不伪装成空清单以外的状态')

  h.setSourcePackError(undefined)
  await h.store.loadSourcePack()
  assert.equal(h.store.get().sourcePack.loadError, undefined, '同类取数成功清空 loadError')
  assert.equal(h.store.get().sourcePack.entries.length, SEED.length)
})

test('N10 源包整份保存失败：error 通知原样带原因，本地清单不变、不写 loadError', async () => {
  const h = makeStore({ saveError: '磁盘满了' })
  h.store.openSourcePack()
  await waitFor(() => h.store.get().sourcePack?.loading === false, 'sourcePack 回包')

  await h.store.removeSourcePackEntry(SEED[0].url)
  const notice = h.store.get().notices.at(-1)
  assert.equal(notice?.level, 'error', '保存失败是动作失败，走 error 通知')
  assert.match(notice?.message ?? '', /磁盘满了/, '宿主原因原样展示（跨 realm 的 Error 前缀不计）')
  assert.equal(h.store.get().sourcePack.loadError, undefined, '动作失败不是取数失败')
  assert.deepEqual(h.store.get().sourcePack.entries.map((entry) => entry.url), SEED.map((entry) => entry.url),
    '保存失败不许改本地清单（否则界面说删了、重启又回来）')
})

test('N10 恢复内置源：成功回执走 success 通知，文案沿用原 notice', async () => {
  const h = makeStore({ restored: 3 })
  h.store.openSourcePack()
  await waitFor(() => h.store.get().sourcePack?.loading === false, 'sourcePack 回包')

  await h.store.restoreSourcePackSeed()
  const notice = h.store.get().notices.at(-1)
  assert.equal(notice?.level, 'success')
  assert.equal(notice?.message, '已恢复 3 条内置源', '文案原样搬运（D9）')
})

// ── 评审 F3（2026-11-28）：校验结论必须绑定到**它验证过的那个地址** ───────────────

test('F3：粘站点首页时，保存的条目不许被标成「已验证」（验的是页面声明的 feed）', async () => {
  const calls = []
  const snapshot = { entries: [], seed: { collectedAt: '2026-10-10', count: 79 } }
  const longTimers = captureLongTimers()
  const { exports } = loadClientModule({ AbortController, setTimeout: longTimers.setTimeout, clearTimeout: longTimers.clearTimeout, URL })
  const store = exports.createReaderStore({
    rpc: async (endpoint, payload) => {
      calls.push([endpoint, payload])
      if (endpoint === 'sourcePack') return { sourcePack: snapshot }
      if (endpoint === 'saveSourcePack') {
        return { sourcePack: { entries: payload.entries, seed: snapshot.seed }, dropped: 0, restored: 0 }
      }
      if (endpoint === 'discoverFeeds') {
        // 用户粘的是站点首页；页面里声明了真正的 feed —— 两者不是同一个地址。
        return {
          url: payload.url,
          candidates: [{
            url: 'https://blog.example/feed.xml', title: '博客', format: 'rss2', itemCount: 20, source: 'page',
          }],
          warnings: [],
        }
      }
      return { changed: 0, unread: 0 }
    },
  })
  store.openSourcePack()
  await waitFor(() => store.get().sourcePack?.loading === false, 'sourcePack 回包')
  store.openSourcePackForm()
  store.setSourcePackDraft({ url: 'https://blog.example/' })
  await store.probeSourcePackUrl()

  const probe = store.get().sourcePack.probe
  assert.equal(probe.ok, true)
  assert.equal(probe.url, 'https://blog.example/feed.xml', '结论记在候选自己的地址上')

  await store.saveSourcePackDraft()
  const entry = calls.findLast(([endpoint]) => endpoint === 'saveSourcePack')[1].entries.at(-1)
  assert.equal(entry.url, 'https://blog.example/', '保存的仍是用户粘贴的地址（不替用户改写）')
  assert.match(entry.note ?? '', /未验证/, '没验证过的地址不许标「已验证」')
  assert.match(entry.note ?? '', /https:\/\/blog\.example\/feed\.xml/, '未验证原因要说清验的是哪一条')
})

test('F3：试读成功后改地址 ⇒ 旧结论作废，新地址不会被标成「已验证」', async () => {
  const calls = []
  const snapshot = { entries: [], seed: { collectedAt: '2026-10-10', count: 79 } }
  const longTimers = captureLongTimers()
  const { exports } = loadClientModule({ AbortController, setTimeout: longTimers.setTimeout, clearTimeout: longTimers.clearTimeout, URL })
  const store = exports.createReaderStore({
    rpc: async (endpoint, payload) => {
      calls.push([endpoint, payload])
      if (endpoint === 'sourcePack') return { sourcePack: snapshot }
      if (endpoint === 'saveSourcePack') {
        return { sourcePack: { entries: payload.entries, seed: snapshot.seed }, dropped: 0, restored: 0 }
      }
      if (endpoint === 'discoverFeeds') {
        if (payload.url === 'https://good.example/feed') {
          return {
            url: payload.url,
            candidates: [{ url: payload.url, title: '好源', format: 'rss2', itemCount: 3, source: 'page' }],
            warnings: [],
          }
        }
        return { url: payload.url, candidates: [], warnings: [{ reason: 'HTTP 404' }] }
      }
      return { changed: 0, unread: 0 }
    },
  })
  store.openSourcePack()
  await waitFor(() => store.get().sourcePack?.loading === false, 'sourcePack 回包')
  store.openSourcePackForm()
  store.setSourcePackDraft({ url: 'https://good.example/feed' })
  await store.probeSourcePackUrl()
  assert.equal(store.get().sourcePack.probe.ok, true, '前置：验证通过')

  // 改主意换一个从未验证过的地址
  store.setSourcePackDraft({ url: 'https://other.example/feed' })
  assert.equal(store.get().sourcePack.probe, undefined, '改地址必须丢掉旧结论')

  // 再点保存：没有 probe 就什么都不该发生（不写盘、不落条目）
  const before = calls.filter(([endpoint]) => endpoint === 'saveSourcePack').length
  await store.saveSourcePackDraft()
  assert.equal(calls.filter(([endpoint]) => endpoint === 'saveSourcePack').length, before,
    '没有有效结论时不许静默写一条「已验证」的条目')
})

test('F3：只改标题 / 分类 / 备注不清掉校验结论（那几项不影响地址能不能当 feed）', async () => {
  const snapshot = { entries: [], seed: { collectedAt: '2026-10-10', count: 79 } }
  const longTimers = captureLongTimers()
  const { exports } = loadClientModule({ AbortController, setTimeout: longTimers.setTimeout, clearTimeout: longTimers.clearTimeout, URL })
  const store = exports.createReaderStore({
    rpc: async (endpoint, payload) => {
      if (endpoint === 'sourcePack') return { sourcePack: snapshot }
      if (endpoint === 'saveSourcePack') {
        return { sourcePack: { entries: payload.entries, seed: snapshot.seed }, dropped: 0, restored: 0 }
      }
      if (endpoint === 'discoverFeeds') {
        return {
          url: payload.url,
          candidates: [{ url: payload.url, title: '好源', format: 'rss2', itemCount: 3, source: 'page' }],
          warnings: [],
        }
      }
      return { changed: 0, unread: 0 }
    },
  })
  store.openSourcePack()
  await waitFor(() => store.get().sourcePack?.loading === false, 'sourcePack 回包')
  store.openSourcePackForm()
  store.setSourcePackDraft({ url: 'https://good.example/feed' })
  await store.probeSourcePackUrl()

  store.setSourcePackDraft({ title: '我起的名字' })
  store.setSourcePackDraft({ category: '科技' })
  store.setSourcePackDraft({ note: '备注' })

  const probe = store.get().sourcePack.probe
  assert.notEqual(probe, undefined, '只改元数据不该丢掉地址的校验结论')
  assert.equal(probe.ok, true)
  assert.equal(probe.url, 'https://good.example/feed')
})

test('M10：probeSourcePackUrl 改地址后丢弃在途旧回包；openSourcePack 保留 saving', async () => {
  const snapshot = { entries: [], seed: { collectedAt: '2026-10-10', count: 79 } }
  const longTimers = captureLongTimers()
  const { exports } = loadClientModule({ AbortController, setTimeout: longTimers.setTimeout, clearTimeout: longTimers.clearTimeout, URL })
  let releaseProbe
  const probeGate = new Promise((resolve) => { releaseProbe = resolve })
  let releaseSave
  const saveGate = new Promise((resolve) => { releaseSave = resolve })
  const store = exports.createReaderStore({
    rpc: async (endpoint, payload) => {
      if (endpoint === 'sourcePack') return { sourcePack: snapshot }
      if (endpoint === 'discoverFeeds') {
        await probeGate
        return {
          url: payload.url,
          candidates: [{ url: payload.url, title: '旧源', format: 'rss2', itemCount: 1, source: 'page' }],
          warnings: [],
        }
      }
      if (endpoint === 'saveSourcePack') {
        await saveGate
        return { sourcePack: { entries: payload.entries, seed: snapshot.seed }, dropped: 0, restored: 0 }
      }
      return { changed: 0, unread: 0 }
    },
  })
  store.openSourcePack()
  await waitFor(() => store.get().sourcePack?.loading === false, 'sourcePack 回包')
  store.openSourcePackForm()
  store.setSourcePackDraft({ url: 'https://old.example/feed' })
  const probing = store.probeSourcePackUrl()
  // 在途期间改了地址，旧 probe 回包必须作废
  store.setSourcePackDraft({ url: 'https://new.example/feed' })
  releaseProbe()
  await probing
  assert.equal(store.get().sourcePack.probe, undefined, '改地址后在途旧 probe 回包不得回写')

  // 制造 saving: true，然后重开视图验证 saving 仍保留
  const removing = store.removeSourcePackEntry('https://never.example/feed')
  assert.equal(store.get().sourcePack.saving, true)
  store.goBack()
  store.openSourcePack()
  assert.equal(store.get().sourcePack.saving, true, '切走重开不得把在飞 saving 重置为 false')
  releaseSave()
  await removing
})
