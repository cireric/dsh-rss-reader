/**
 * 整篇翻译的客户端链路（R7 04，spec §4.3 / §4.6 / §4.8 / 验收 3/4/5/6/10）。
 *
 * 这里只钉票面承诺的可见行为：
 *   ① 第一批 = 视口内可见块（用桩 getBoundingClientRect 喂矩形），可见集为空才从第一块退化；
 *   ② 之后批次串行、每批 ≤12 块 / ≤2000 字符（单块 2000–6000 独占 ≤6000）；
 *   ③ 进度从 1/N 到 N/N，全部完成 status='done'；
 *   ④ 可翻字符 30001 ⇒ 零请求并提示；恰好 30000 ⇒ 15 批正常完成；
 *   ⑤ 切条目后不再发新批（在途最多 +1 后不变）。
 *
 * 假 rpc 记录每批 payload —— 判据是「用户能看到的批次与进度」，不是内部计划数组。
 */
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { articleOf, cleanupAll, itemOf, mount, openArticle, skip } from './helpers/translate-harness.mjs'

afterEach(cleanupAll)

/** 当前唯一的译文条目（本组用例每篇只翻译一场）。 */
function translationOf(h) {
  return [...h.store.get().translations.values()][0]
}

/** 等这一场翻译进入完成态（整篇多批，给足超时）。 */
async function waitDone(h, timeout = 10000) {
  await h.waitFor(() => translationOf(h)?.status === 'done', { label: '整篇翻译完成', timeout })
}

/**
 * 只让 0 号块落在视口里：容器 0..80，块高 50、间距 100。
 * 其余元素返回零矩形 —— 正文布局在 jsdom 里本来就不存在，本用例只关心选批。
 */
function stubViewport(h) {
  h.win.Element.prototype.getBoundingClientRect = function () {
    const block = this.getAttribute?.('data-rss-block')
    if (block !== null && block !== undefined) {
      const index = Number(block)
      const top = 10 + index * 100
      return { top, bottom: top + 50, left: 0, right: 600 }
    }
    if (this.getAttribute?.('data-rss-scroll') === 'article') {
      return { top: 0, bottom: 80, left: 0, right: 600 }
    }
    return { top: 0, bottom: 0, left: 0, right: 0 }
  }
}

test('R7 04 视口优先：第一批只含屏幕内可见块，其余按文档顺序续批', skip, async () => {
  const blocks = [
    { kind: 'p', text: '第一段' },
    { kind: 'p', text: '第二段' },
    { kind: 'p', text: '第三段' },
  ]
  const h = await mount({ items: [itemOf('a')], articles: { a: articleOf('a', blocks) } })
  try {
    await openArticle(h, 'a')
    stubViewport(h)
    h.$('[data-rss-translate]').click()
    await h.waitFor(() => h.calls('translateBatch').length >= 1, { label: '发出第一批' })
    const first = h.calls('translateBatch')[0].payload
    assert.deepEqual(first.items.map((item) => item.id), ['b0'], '屏幕内只有 b0，第一批不许把 b1/b2 也带上')
    await waitDone(h)
    const payloads = h.calls('translateBatch').map((call) => call.payload)
    assert.equal(payloads.length, 2, 'b0 一批 + 剩余两块一批')
    assert.deepEqual(payloads[1].items.map((item) => item.id), ['b1', 'b2'], '剩余批按文档顺序')
    const entry = translationOf(h)
    assert.equal(entry.blocks.size, 3)
    assert.equal(entry.total, 3)
  } finally {
    h.cleanup()
  }
})

test('R7 04 串行且守批次上限：同时只有一批在飞，≤12 块 / ≤2000 字符', skip, async () => {
  const blocks = Array.from({ length: 30 }, (_, index) => ({ kind: 'p', text: '段'.repeat(100) + index }))
  let inFlight = 0
  let maxInFlight = 0
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', blocks) },
    translateBatch: async (payload) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      // 给后一批一个「抢跑」的机会：真串行时它永远等不到。
      await new Promise((resolve) => setTimeout(resolve, 2))
      inFlight -= 1
      return { value: { model: 'fake/m', items: payload.items.map((item) => ({ id: item.id, text: '译:' + item.text })) } }
    },
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await waitDone(h)
    const payloads = h.calls('translateBatch').map((call) => call.payload)
    assert.equal(maxInFlight, 1, '同一时刻只许一批在飞')
    assert.deepEqual(payloads.map((payload) => payload.items.length), [12, 12, 6])
    for (const payload of payloads) {
      assert.ok(payload.items.length <= 12, '每批 ≤12 块')
      const chars = payload.items.reduce((sum, item) => sum + item.text.length, 0)
      assert.ok(chars <= 2000, '每批 ≤2000 字符，实际 ' + chars)
    }
    const ids = payloads.flatMap((payload) => payload.items.map((item) => item.id))
    assert.deepEqual(ids, blocks.map((_, index) => 'b' + index), '批次按文档顺序覆盖全篇、不重不漏')
    const entry = translationOf(h)
    assert.equal(entry.status, 'done')
    assert.equal(entry.blocks.size, 30)
    assert.equal(entry.total, 30)
  } finally {
    h.cleanup()
  }
})

test('R7 04 进度：30000 字符恰好放行，15 批从 1/15 走到 15/15', skip, async () => {
  const blocks = Array.from({ length: 15 }, () => ({ kind: 'p', text: '字'.repeat(2000) }))
  const h = await mount({ items: [itemOf('a')], articles: { a: articleOf('a', blocks) } })
  try {
    await openArticle(h, 'a')
    const seen = []
    const unsubscribe = h.store.subscribe(() => {
      const entry = translationOf(h)
      if (entry === undefined) return
      const progress = entry.blocks.size + '/' + entry.total
      if (seen[seen.length - 1] !== progress) seen.push(progress)
    })
    h.$('[data-rss-translate]').click()
    await waitDone(h)
    unsubscribe()
    assert.deepEqual(
      seen.filter((value) => value !== '0/15'),
      Array.from({ length: 15 }, (_, index) => (index + 1) + '/15'),
      '进度必须从 1/15 递增到 15/15',
    )
    const payloads = h.calls('translateBatch').map((call) => call.payload)
    assert.equal(payloads.length, 15, '30000 / 2000 = 15 批')
    for (const payload of payloads) {
      assert.equal(payload.items.length, 1, '每块 2000 字符 ⇒ 一批只能装一块')
      assert.equal(payload.items[0].text.length, 2000)
    }
    assert.equal(h.$('[data-rss-translate-progress]').textContent, '已译 15/15 块')
    const entry = translationOf(h)
    assert.equal(entry.status, 'done')
    assert.equal(entry.blocks.size, 15)
    assert.equal(entry.total, 15)
  } finally {
    h.cleanup()
  }
})

test('R7 04 整篇 30001 字符：直接拒绝并提示，零请求、零条目', skip, async () => {
  const blocks = [
    ...Array.from({ length: 14 }, () => ({ kind: 'p', text: '字'.repeat(2000) })),
    { kind: 'p', text: '字'.repeat(2001) },
  ]
  const h = await mount({ items: [itemOf('a')], articles: { a: articleOf('a', blocks) } })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await h.settle()
    assert.equal(h.calls('translateBatch').length, 0, '超过 30000 时一条请求都不许发')
    assert.equal(h.store.get().translations.size, 0, '拒绝不留半截翻译态')
    const notice = h.store.get().notices.at(-1)?.message ?? ''
    assert.match(notice, /30001/)
    assert.match(notice, /30000/)
    assert.equal(h.$('[data-rss-translate-progress]'), null)
  } finally {
    h.cleanup()
  }
})

test('R7 04 长块三档：5000 字独占一批，6001 字原位标「段落过长未翻译」', skip, async () => {
  const blocks = [
    { kind: 'p', text: '超'.repeat(6001) },
    { kind: 'p', text: '长'.repeat(5000) },
    { kind: 'p', text: '短' },
  ]
  const h = await mount({ items: [itemOf('a')], articles: { a: articleOf('a', blocks) } })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await waitDone(h)
    const payloads = h.calls('translateBatch').map((call) => call.payload)
    assert.deepEqual(payloads.map((payload) => payload.items.map((item) => item.id)), [['b1'], ['b2']])
    assert.equal(payloads[0].items[0].text.length, 5000, '2000–6000 的块独占一批，原样整块发送')
    assert.equal(h.$$('[data-rss-translation="0"]').length, 0, '超长块不产生译文段')
    assert.equal(h.$('[data-rss-translation-too-long="0"]').textContent, '段落过长未翻译')
    const entry = translationOf(h)
    assert.equal(entry.total, 2, 'Y 不含超长块')
    assert.equal(entry.blocks.size, 2)
    assert.equal(entry.status, 'done')
  } finally {
    h.cleanup()
  }
})

test('R7 04 切条目中止：在途那批跑完后不再发新批', skip, async () => {
  const blocks = Array.from({ length: 30 }, (_, index) => ({ kind: 'p', text: '段'.repeat(100) + index }))
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const h = await mount({
    items: [itemOf('a'), itemOf('b')],
    articles: {
      a: articleOf('a', blocks),
      b: articleOf('b', [{ kind: 'p', text: '另一篇' }]),
    },
    translateBatch: async (payload) => {
      await gate
      return { value: { model: 'fake/m', items: payload.items.map((item) => ({ id: item.id, text: '译:' + item.text })) } }
    },
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await h.waitFor(() => h.calls('translateBatch').length === 1, { label: '第一批在途' })
    await openArticle(h, 'b')
    release()
    await h.waitFor(() => translationOf(h)?.status === 'stopped', { label: '旧场次被标停' })
    await h.settle()
    assert.equal(h.calls('translateBatch').length, 1, '切条目后最多只有那一条在途请求，之后不许再发')
    assert.equal(h.store.get().article?.itemId, 'b')
  } finally {
    h.cleanup()
  }
})

// ─── TR-03 翻译用量：整篇累计一行的显示与文案结构 ───

/** 一批成功回包：译文照旧，另带这一批的 usage / durationMs（模拟宿主回包）。 */
function usageSuccessOf(payload, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, durationMs }) {
  return {
    value: {
      model: 'fake/m',
      items: payload.items.map((item) => ({ id: item.id, text: '译:' + item.text })),
      usage: {
        inputTokens,
        outputTokens,
        ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
        ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
      },
      durationMs,
    },
  }
}

const USAGE = '[data-rss-translate-usage]'

test('TR-03 用量行：两批相加，缓存括注分列输入数，用时四舍五入到整数秒', skip, async () => {
  const blocks = [
    { kind: 'p', text: '第一段' },
    { kind: 'p', text: '第二段' },
    { kind: 'p', text: '第三段' },
  ]
  let batch = 0
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', blocks) },
    translateBatch: async (payload) => {
      batch += 1
      return batch === 1
        ? usageSuccessOf(payload, { inputTokens: 8230, outputTokens: 1540, cacheReadTokens: 6100, durationMs: 12000 })
        : usageSuccessOf(payload, { inputTokens: 4115, outputTokens: 670, cacheReadTokens: 3700, durationMs: 26400 })
    },
  })
  try {
    await openArticle(h, 'a')
    stubViewport(h) // 只有 b0 在视口内 ⇒ 两块一批：先 b0，再 b1+b2
    h.$('[data-rss-translate]').click()
    await waitDone(h)
    const line = h.$(USAGE)
    assert.ok(line !== null, '至少一批带回 usage 就必须显示累计行')
    assert.equal(line.textContent, '12345↑（缓存 9800） 2210↓ 38s',
      '输入数只算未缓存输入（8230+4115），缓存单独括注；不把缓存并进输入数')
    // 视觉上用箭头省宽度，读屏器必须听到完整说法（user story 12）。
    assert.equal(line.getAttribute('aria-label'), '输入 12345（缓存 9800）· 输出 2210 · 38 秒')
    // 显示位置：与进度同一状态区（读屏器播报进度时一并读到），不新开浮层。
    // 两者还在**同一个不可拆的 flex 组**里：窄栏里要么同排、要么整组换行（2026-11-29 布局修复）。
    assert.equal(line.parentElement, h.$('[data-rss-translate-status]'), '用量与进度必须同组')
    assert.equal(h.$('[data-rss-translate-status]').children.length, 2, '组里同时有进度与用量')
    assert.equal(line.getAttribute('role'), 'status')
    assert.ok(
      (h.$('[data-rss-translate-progress]').compareDocumentPosition(line) & h.win.Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      '用量行紧跟在进度之后',
    )
  } finally {
    h.cleanup()
  }
})

test('TR-03 缓存写：cacheWrite>0 另加括注；缓存两项皆零时整段括注省略', skip, async () => {
  const one = [{ kind: 'p', text: '一段' }]
  const writes = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', one) },
    translateBatch: async (payload) => usageSuccessOf(payload, {
      inputTokens: 500, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 25, durationMs: 2000,
    }),
  })
  try {
    await openArticle(writes, 'a')
    writes.$('[data-rss-translate]').click()
    await waitDone(writes)
    assert.equal(writes.$(USAGE).textContent, '500↑（缓存写 25） 20↓ 2s')
  } finally {
    writes.cleanup()
  }

  const none = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', one) },
    translateBatch: async (payload) => usageSuccessOf(payload, {
      inputTokens: 500, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, durationMs: 2000,
    }),
  })
  try {
    await openArticle(none, 'a')
    none.$('[data-rss-translate]').click()
    await waitDone(none)
    assert.equal(none.$(USAGE).textContent, '500↑ 20↓ 2s', '零缓存不显示「（缓存 0）」')
  } finally {
    none.cleanup()
  }
})

test('TR-03 未知态：模型不回 usage 时显示「用量未知 · N 秒」，不是 0', skip, async () => {
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', [{ kind: 'p', text: '一段' }]) },
    // 只回墙钟、不回 usage：用时是 host 自测的，不该因为模型不回 usage 就一起消失。
    translateBatch: async (payload) => ({
      value: {
        model: 'fake/m',
        items: payload.items.map((item) => ({ id: item.id, text: '译:' + item.text })),
        durationMs: 5000,
      },
    }),
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await waitDone(h)
    assert.equal(h.$(USAGE).textContent, '用量未知 · 5s')
    assert.equal(/输入|输出/.test(h.$(USAGE).textContent), false, '没有数据不等于没有花费：不许显示 0')
  } finally {
    h.cleanup()
  }
})

test('TR-03 首批在飞：只显示进度，不显示 token 部分', skip, async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', [{ kind: 'p', text: '一段' }]) },
    translateBatch: async (payload) => {
      await gate
      return usageSuccessOf(payload, { inputTokens: 100, outputTokens: 10, durationMs: 1000 })
    },
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await h.waitFor(() => h.calls('translateBatch').length === 1, { label: '首批在途' })
    assert.ok(h.$('[data-rss-translate-progress]') !== null, '进度照常显示')
    assert.equal(h.$(USAGE), null, '零个已结算批时不显示用量（还没有可累计的数）')
    release()
    await waitDone(h)
    assert.equal(h.$(USAGE).textContent, '100↑ 10↓ 1s')
  } finally {
    h.cleanup()
  }
})

test('TR-03 首批就超时：只报「用量未知」，不许声称「0 秒」', skip, async () => {
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', [{ kind: 'p', text: '一段' }]) },
    // 超时：流没走完，既没有 usage 也没有墙钟（宿主只对跑完的流计时）。
    translateBatch: async () => ({
      error: { code: 'translate-failed', message: '超时（60s）', details: { reason: 'timeout' } },
    }),
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await h.waitFor(() => translationOf(h)?.status === 'done', { label: '超时后本轮结束' })
    await h.settle()
    assert.equal(h.$(USAGE).textContent, '用量未知', '没有数据就不编一个 0 秒的测量值')
  } finally {
    h.cleanup()
  }
})
