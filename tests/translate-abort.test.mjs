/**
 * 中止、继续与全局单任务（R7 06，spec §4.1 / §4.6 / D18 / D19 / 验收 10 / 11 / 15）。
 *
 * 判据只用读者能看见的东西 + 假 rpc 的请求记录：
 *   ① 在飞时点「停止」⇒ 不再发下一批，按钮变「继续翻译（N/M）」；
 *   ② 点继续只发剩余批，已成功写回的块不重发；
 *   ③ Esc / j / 组件卸载（切面板）同样中止，且回来**不自动续**；
 *   ④ 连点两次「译」只有一场在跑（同一时刻最多一批在飞）。
 */
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { articleOf, cleanupAll, itemOf, mount, openArticle, skip } from './helpers/translate-harness.mjs'

afterEach(cleanupAll)

/** 30 块 × 100 字 = 12 / 12 / 6 三批（每批 ≤12 块且 ≤2000 字）。 */
const MANY = Array.from({ length: 30 }, (_, index) => ({ kind: 'p', text: '段'.repeat(100) + index }))

function translationOf(h) {
  return [...h.store.get().translations.values()][0]
}

function successOf(payload) {
  return {
    value: {
      model: 'fake/m',
      items: payload.items.map((item) => ({ id: item.id, text: '译:' + item.text })),
    },
  }
}

/** 可控闸门：release() 之前 translateBatch 一直挂起，用来制造「在途」。 */
function gateOf() {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  return { gate, release }
}

test('R7 06 停止：在途批跑完不再发下一批；继续只补剩余块，已译块不重发', skip, async () => {
  const second = gateOf()
  let inFlight = 0
  let maxInFlight = 0
  let calls = 0
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', MANY) },
    translateBatch: async (payload) => {
      calls += 1
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        if (calls === 2) await second.gate
        return successOf(payload)
      } finally {
        inFlight -= 1
      }
    },
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await h.waitFor(() => h.calls('translateBatch').length === 2, { label: '第二批在途' })
    assert.equal(h.$('[data-rss-translate]').textContent, '停止', '在译时按钮必须是「停止」')
    assert.equal(h.$('[data-rss-translate]').getAttribute('data-rss-translate-state'), 'stop')

    h.$('[data-rss-translate]').click()
    await h.waitFor(() => h.$('[data-rss-translate]').textContent.startsWith('继续翻译'), { label: '停止后按钮变继续' })
    const stopped = translationOf(h)
    assert.equal(stopped.status, 'stopped')
    assert.equal(stopped.blocks.size, 12, '第一批已成功写回的 12 块必须保留')
    assert.equal(stopped.total, 30)
    assert.equal(stopped.blocks.size, 12)
    assert.equal(h.$('[data-rss-translate]').textContent, '继续翻译（18/30）')

    // 放行在途那一批：spec §4.6 允许它跑完，**结果必须写回**（评审修复 A3）——
    // 否则「继续」会把这一批已经付过钱的段落重发一遍。
    second.release()
    await h.waitFor(() => translationOf(h)?.blocks.size === 24, { label: '在途批结果写回已停止的场次' })
    await h.settle()
    assert.equal(h.calls('translateBatch').length, 2, '停止后最多只有那一条在途请求，之后不许再发')
    assert.equal(translationOf(h).status, 'stopped')
    assert.equal(translationOf(h).blocks.size, 24, '在途批的译文必须保留')
    assert.equal(h.$('[data-rss-translate]').textContent, '继续翻译（6/30）')

    h.$('[data-rss-translate]').click()
    await h.waitFor(() => h.calls('translateBatch').length === 3, { label: '继续只补最后一小批' })
    await h.waitFor(() => translationOf(h)?.status === 'done', { label: '继续后整篇完成' })
    await h.settle()

    const laterIds = h.calls('translateBatch').slice(2)
      .flatMap((call) => call.payload.items.map((item) => item.id))
    for (const call of h.calls('translateBatch').slice(0, 2)) {
      const sentIds = call.payload.items.map((item) => item.id)
      for (const id of sentIds) {
        assert.equal(laterIds.includes(id), false, '继续翻译不许重发已成功写回的块 ' + id)
      }
    }
    assert.deepEqual(laterIds, MANY.map((_, index) => 'b' + index).slice(24),
      '继续只补剩余块（前两批已在停止前 / 在途时写回），且按文档顺序')
    const entry = translationOf(h)
    assert.equal(entry.status, 'done')
    assert.equal(entry.blocks.size, 30)
    assert.equal(maxInFlight, 1, '批次必须串行：同一时刻只有一批在飞')
  } finally {
    h.cleanup()
  }
})

test('R7 06 Esc 回列表：在途批跑完后不再发新批', skip, async () => {
  const first = gateOf()
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', MANY) },
    translateBatch: async (payload) => { await first.gate; return successOf(payload) },
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await h.waitFor(() => h.calls('translateBatch').length === 1, { label: '第一批在途' })
    h.press('Escape')
    await h.settle()
    assert.equal(h.store.get().view, 'list', 'Esc 必须回到列表')
    first.release()
    await h.waitFor(() => translationOf(h)?.status === 'stopped', { label: '旧场次被标停' })
    await h.settle()
    assert.equal(h.calls('translateBatch').length, 1, '离开正文后不许再发下一批')
    assert.equal(translationOf(h).blocks.size, 12, '在途批跑完的译文仍要保留（继续时不重发）')
  } finally {
    h.cleanup()
  }
})

test('R7 06 j 换条目：不依赖组件卸载，在途批跑完后不再发新批', skip, async () => {
  const first = gateOf()
  const h = await mount({
    items: [itemOf('a'), itemOf('b')],
    articles: { a: articleOf('a', MANY), b: articleOf('b', [{ kind: 'p', text: '另一篇' }]) },
    translateBatch: async (payload) => { await first.gate; return successOf(payload) },
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await h.waitFor(() => h.calls('translateBatch').length === 1, { label: '第一批在途' })
    h.press('j')
    await h.waitFor(() => h.store.get().article?.itemId === 'b', { label: '换到下一篇' })
    first.release()
    await h.waitFor(() => translationOf(h)?.status === 'stopped', { label: '旧场次被标停' })
    await h.settle()
    assert.equal(h.calls('translateBatch').length, 1, '换条目后不许再给旧文章发新批')
    assert.equal(translationOf(h).blocks.size, 12, '换条目也不许丢掉在途批已产出的译文')
    assert.equal(h.store.get().article?.itemId, 'b')
  } finally {
    h.cleanup()
  }
})

test('R7 06 切面板再回来：译文与进度还在、不自动续；手动继续才发请求', skip, async () => {
  const second = gateOf()
  let calls = 0
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', MANY) },
    translateBatch: async (payload) => {
      calls += 1
      if (calls === 2) await second.gate
      return successOf(payload)
    },
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await h.waitFor(() => h.calls('translateBatch').length === 2, { label: '第二批在途' })
    await h.remount()
    await h.waitFor(() => translationOf(h)?.status === 'stopped', { label: '卸载即中止' })

    const afterSwitch = translationOf(h)
    assert.equal(afterSwitch.status, 'stopped', '切走必须中止，不是继续跑')
    assert.equal(afterSwitch.blocks.size, 12, '切回来进度必须还在')
    assert.equal(afterSwitch.blocks.size, 12, '切回来译文必须还在')
    assert.equal(h.store.get().view, 'article', '面板切回来仍停在正文页')
    assert.equal(h.$('[data-rss-translate]').textContent, '继续翻译（18/30）')
    assert.equal(h.calls('translateBatch').length, 2, '切回来不许自动续翻')

    second.release()
    await h.waitFor(() => translationOf(h)?.blocks.size === 24, { label: '在途批结果写回' })
    await h.settle()
    assert.equal(h.calls('translateBatch').length, 2, '在途批的迟到回包也不许触发后续批')
    assert.equal(h.$('[data-rss-translate]').textContent, '继续翻译（6/30）')

    h.$('[data-rss-translate]').click()
    await h.waitFor(() => h.calls('translateBatch').length === 3, { label: '手动继续发最后一小批' })
    await h.waitFor(() => translationOf(h)?.status === 'done', { label: '继续完成' })
  } finally {
    h.cleanup()
  }
})

test('R7 06 切到设置再回来：同样中止；重开文章后显示继续，不自动续', skip, async () => {
  const first = gateOf()
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', MANY) },
    translateBatch: async (payload) => { await first.gate; return successOf(payload) },
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await h.waitFor(() => h.calls('translateBatch').length === 1, { label: '第一批在途' })
    h.store.openSettings()
    await h.settle()
    assert.equal(h.store.get().view, 'settings')
    first.release()
    await h.waitFor(() => translationOf(h)?.status === 'stopped', { label: '切设置即中止' })
    await h.settle()
    assert.equal(h.calls('translateBatch').length, 1, '切设置后不许再发新批')

    h.store.closeSettings()
    await h.store.openArticle()
    await h.waitFor(() => h.store.get().article?.itemId === 'a', { label: '重开文章' })
    await h.settle()
    assert.equal(translationOf(h).blocks.size, 12, '在途批跑完的译文仍要保留（不是白花钱）')
    assert.equal(translationOf(h).blocks.size, 12)
    assert.equal(h.$('[data-rss-translate]').textContent, '继续翻译（18/30）')
    assert.equal(h.calls('translateBatch').length, 1, '重开文章不许自动续翻')
  } finally {
    h.cleanup()
  }
})

test('R7 06 全局单任务：连点两次「译」只有一场在跑，请求不并发', skip, async () => {
  const gate = gateOf()
  let inFlight = 0
  let maxInFlight = 0
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', MANY) },
    translateBatch: async (payload) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        await gate.gate
        return successOf(payload)
      } finally {
        inFlight -= 1
      }
    },
  })
  try {
    await openArticle(h, 'a')
    const first = h.store.requestTranslate()
    await h.waitFor(() => h.calls('translateBatch').length === 1, { label: '第一场已开始' })
    await h.store.requestTranslate()
    await h.settle()
    assert.equal(h.calls('translateBatch').length, 1, '第二次点「译」不许再发一场')
    assert.equal(translationOf(h).status, 'running')
    gate.release()
    await first
    await h.waitFor(() => translationOf(h)?.status === 'done', { label: '第一场跑完' })
    assert.equal(maxInFlight, 1, '两场翻译不许并发')
  } finally {
    h.cleanup()
  }
})

test('R7 06 重试也是一场翻译：重试在飞时点「继续翻译」不许两批并发，done 不重复累计', skip, async () => {
  // 两块各 3000 字 ⇒ 每块独占一批。第一场：b0 成功、b1 失败；随后手动重试 b1（闸门挂住）。
  const blocks = [
    { kind: 'p', text: '甲'.repeat(3000) },
    { kind: 'p', text: '乙'.repeat(3000) },
  ]
  const retryGate = gateOf()
  let calls = 0
  let inFlight = 0
  let maxInFlight = 0
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', blocks) },
    translateBatch: async (payload) => {
      calls += 1
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        if (calls === 3) await retryGate.gate // 第 3 次 = 手动重试 b1
        if (calls === 2) {
          return { error: { code: 'translate-failed', message: '模型失败', details: { reason: 'timeout' } } }
        }
        return successOf(payload)
      } finally {
        inFlight -= 1
      }
    },
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await h.waitFor(() => translationOf(h)?.status === 'done' && translationOf(h)?.failures.size === 1,
      { label: '第一场：b1 失败收尾' })
    assert.equal(h.calls('translateBatch').length, 2)
    assert.equal(translationOf(h).blocks.size, 1)

    h.$('[data-rss-translation-retry]').click()
    await h.waitFor(() => h.calls('translateBatch').length === 3, { label: '重试在飞' })

    // 重试还挂着时点「继续翻译」：beginSession 必须先中止并等这条在途请求落地，不能立刻发新批。
    // 2026-11-26 起「还缺块」一律显示继续（不再显示重译），同一套全局单任务仍然适用。
    const next = h.$('[data-rss-translate]')
    assert.match(next.textContent, /^继续翻译/, '缺一块时按钮必须是继续翻译')
    next.click()
    await h.settle()
    assert.equal(h.calls('translateBatch').length, 3, '重试在飞时不许再发新的一批')

    retryGate.release()
    await h.waitFor(() => translationOf(h)?.status === 'done' && translationOf(h)?.blocks.size === 2,
      { label: '继续翻译完成' })
    await h.settle()
    assert.equal(maxInFlight, 1, '同一时刻只许一批在飞（重试也参与全局单任务）')
    // 重试那一批落地时已经把 b1 补齐（status 变 done）⇒ 随后排到的「继续」发现没有缺块就不发请求。
    assert.equal(h.calls('translateBatch').length, 3, '首场 2 批 + 重试 1 批；继续无缺块时不发')
    assert.equal(translationOf(h).blocks.size, 2, 'blocks.size 必须等于 total，旧重试回包不许重复累计')
    assert.equal(translationOf(h).total, 2)
    assert.equal(translationOf(h).blocks.size, 2)
  } finally {
    h.cleanup()
  }
})

test('R7 优化 翻译途中换目标语言：旧语言不再发后续批，已译结果留在旧键', skip, async () => {
  // 三块各 3000 字 ⇒ 每块独占一批。第一批成功后第二批发到一半时换语言。
  const blocks = Array.from({ length: 3 }, (_, index) => ({ kind: 'p', text: '段'.repeat(3000) + index }))
  const second = gateOf()
  let calls = 0
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', blocks) },
    translateBatch: async (payload) => {
      calls += 1
      if (calls === 2) await second.gate
      return successOf(payload)
    },
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await h.waitFor(() => calls === 2, { label: '第二批在飞' })
    h.store.setTranslateTarget('en')
    await h.settle()
    assert.equal(h.store.get().translateTarget, 'en', '语言立即生效')
    second.release()
    await h.settle()
    // 在途那批允许跑完并写回旧语言键；之后不许再发第三批。
    await h.waitFor(() => h.calls('translateBatch').length === 2 && h.store.get().translations.size === 1,
      { label: '在途批落地' })
    assert.equal(h.calls('translateBatch').length, 2, '换语言后旧语言不再发后续批')
    const old = [...h.store.get().translations.entries()][0]
    assert.ok(old[0].endsWith(':zh-CN'), '旧场次写回的是旧语言的键')
    assert.equal(h.$('[data-rss-translate]').getAttribute('data-rss-translate-state'), 'translate',
      '新语言没有译文 ⇒ 按钮回到「译」')
  } finally {
    h.cleanup()
  }
})

test('R7 优化 翻译途中按 t：不重启整篇', skip, async () => {
  const first = gateOf()
  let calls = 0
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', MANY) },
    translateBatch: async (payload) => {
      calls += 1
      if (calls === 1) await first.gate
      return successOf(payload)
    },
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await h.waitFor(() => calls === 1, { label: '第一批在飞' })
    h.press('t')
    await h.settle()
    first.release()
    await h.waitFor(() => translationOf(h)?.status === 'done', { label: '翻译完成' })
    await h.settle()
    // MANY = 3 批；按 t 若重启会多出整轮请求。
    assert.equal(h.calls('translateBatch').length, 3, '在译时按 t 不许中止重发')
  } finally {
    h.cleanup()
  }
})

// ─── TR-03 用量全生命周期：停止保留 / 续译累计 / 重译清零 / 换篇消失 ───

const USAGE = '[data-rss-translate-usage]'

/** 等这一场翻译进入完成态（整篇多批，给足超时）。 */
async function waitDone(h, timeout = 10000) {
  await h.waitFor(() => translationOf(h)?.status === 'done', { label: '整篇翻译完成', timeout })
}

/** 成功回包：译文 + 这一批的用量（每批数字不同，累计结果才能被区分出来）。 */
function usageSuccessOf(payload, usage, durationMs) {
  return {
    value: {
      model: 'fake/m',
      items: payload.items.map((item) => ({ id: item.id, text: '译:' + item.text })),
      usage,
      durationMs,
    },
  }
}

test('TR-03 停止保留已累计用量；继续翻译在同一行上累加（不清零、不重发）', skip, async () => {
  const second = gateOf()
  let calls = 0
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', MANY) },
    translateBatch: async (payload) => {
      calls += 1
      if (calls === 2) await second.gate
      // 每批 1000 输入 / 100 输出 / 10 秒：三批跑完应是 3000 / 300 / 30 秒。
      return usageSuccessOf(payload, { inputTokens: 1000, outputTokens: 100 }, 10000)
    },
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await h.waitFor(() => h.calls('translateBatch').length === 2, { label: '第二批在途' })
    h.$('[data-rss-translate]').click() // 停止
    await h.waitFor(() => h.$('[data-rss-translate]').textContent.startsWith('继续翻译'), { label: '停止后按钮变继续' })
    assert.equal(h.$(USAGE).textContent, '1000↑ 100↓ 10s',
      '停止时不抹掉已经花掉的用量（没翻完 ≠ 没花钱）')
    // 继续态按钮已经写着「（还剩 58/M）」：进度 span 再报一遍只是白占宽度（2026-11-29 P2）。
    assert.equal(h.$('[data-rss-translate-progress]'), null, '继续翻译态不重复渲染进度')

    // 在途那一批仍会跑完并写回（A3）：它的用量也必须计入。
    second.release()
    await h.waitFor(() => translationOf(h)?.blocks.size === 24, { label: '在途批结果写回' })
    await h.settle()
    assert.equal(h.$(USAGE).textContent, '2000↑ 200↓ 20s', '在途批的用量随译文一起写回')

    h.$('[data-rss-translate]').click() // 继续翻译
    await h.waitFor(() => translationOf(h)?.status === 'done', { label: '继续后整篇完成' })
    await h.settle()
    assert.equal(h.$(USAGE).textContent, '3000↑ 300↓ 30s',
      '继续翻译在同一篇上累加：一行始终等于这篇的真实总花费')
    assert.equal(h.$('[data-rss-translate-progress]').textContent, '已译 30/30 块', '跑完之后进度回得来')
    assert.equal(h.calls('translateBatch').length, 3, '续译只补剩余批（零额外 RPC：显示成本本身不产生成本）')
  } finally {
    h.cleanup()
  }
})

test('TR-03 重译清零：新一场从零累计，不被上一场的数字污染', skip, async () => {
  let calls = 0
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', [{ kind: 'p', text: '一段' }]) },
    translateBatch: async (payload) => {
      calls += 1
      // 第一场：大数字；重译那一场：小数字。加起来若还在就说明没清零。
      return calls === 1
        ? usageSuccessOf(payload, { inputTokens: 8000, outputTokens: 900 }, 30000)
        : usageSuccessOf(payload, { inputTokens: 7, outputTokens: 7 }, 2000)
    },
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await waitDone(h)
    assert.equal(h.$(USAGE).textContent, '8000↑ 900↓ 30s')

    // 全部译完 ⇒ 按钮是「重译」；点它建新条目（blocks / usage 都从空开始）。
    assert.equal(h.$('[data-rss-translate]').getAttribute('data-rss-translate-state'), 'retranslate')
    h.$('[data-rss-translate]').click()
    await h.waitFor(() => h.calls('translateBatch').length === 2, { label: '重译第一批' })
    await waitDone(h)
    assert.equal(h.$(USAGE).textContent, '7↑ 7↓ 2s', '重译从零重新累计，第二次花费不被第一次污染')
  } finally {
    h.cleanup()
  }
})

test('TR-03 换篇消失：用量是阅读期投影，随译文条目一起不可见', skip, async () => {
  const h = await mount({
    items: [itemOf('a'), itemOf('b')],
    articles: {
      a: articleOf('a', [{ kind: 'p', text: '甲' }]),
      b: articleOf('b', [{ kind: 'p', text: '乙' }]),
    },
    translateBatch: async (payload) => usageSuccessOf(payload, { inputTokens: 500, outputTokens: 50 }, 4000),
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await waitDone(h)
    assert.equal(h.$(USAGE).textContent, '500↑ 50↓ 4s')

    await openArticle(h, 'b')
    assert.equal(h.$(USAGE), null, '换一篇后不显示上一篇的用量（不跨篇累计、不冒充账目）')
    assert.equal(h.store.get().translations.size, 1, '旧条目仍在内存里，只是按 key 不可见')
  } finally {
    h.cleanup()
  }
})

test('TR-03 失败批计入用量：连续失败重试时显示数持续增长（拍板 A 的行为面）', skip, async () => {
  // 三块各 1000 字 ⇒ 两批（[b0,b1] + [b2]）：第一批成功，第二次起的截断都打在 b2 那一批上。
  const blocks = [
    { kind: 'p', text: '甲'.repeat(1000) },
    { kind: 'p', text: '乙'.repeat(1000) },
    { kind: 'p', text: '丙'.repeat(1000) },
  ]
  let calls = 0
  const truncation = {
    error: {
      code: 'translate-failed',
      message: '输出被截断（达到输出上限）',
      details: { reason: 'truncated', usage: { inputTokens: 2000, outputTokens: 64 }, durationMs: 9000 },
    },
  }
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', blocks) },
    translateBatch: async (payload) => {
      calls += 1
      if (calls === 1) return usageSuccessOf(payload, { inputTokens: 100, outputTokens: 10 }, 1000)
      if (calls === 2 || calls === 3) return truncation
      return usageSuccessOf(payload, { inputTokens: 5, outputTokens: 1 }, 1000)
    },
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await waitDone(h)
    assert.equal(h.$(USAGE).textContent, '2100↑ 74↓ 10s',
      '截断批的用量也计入：流已结束、花费可知，抹掉就是低估真实支出')

    h.$$('[data-rss-translation-retry]')[0].click()
    await h.waitFor(() => h.calls('translateBatch').length === 3, { label: '重试发出' })
    await h.settle()
    assert.equal(h.$(USAGE).textContent, '4100↑ 138↓ 19s', '重试再失败：显示数继续增长')

    h.$$('[data-rss-translation-retry]')[0].click()
    await h.waitFor(() => translationOf(h)?.failures.size === 0, { label: '重试成功' })
    await h.settle()
    assert.equal(h.$(USAGE).textContent, '4105↑ 139↓ 20s', '失败重试的支出也在这篇的总花费里')
  } finally {
    h.cleanup()
  }
})

test('TR-03 停止时在途批失败：失败信封带回的用量仍要计入（不吞掉已花掉的钱）', skip, async () => {
  const second = gateOf()
  let calls = 0
  const h = await mount({
    items: [itemOf('a')],
    articles: { a: articleOf('a', MANY) },
    translateBatch: async (payload) => {
      calls += 1
      if (calls === 1) return usageSuccessOf(payload, { inputTokens: 100, outputTokens: 10 }, 1000)
      await second.gate
      return {
        error: {
          code: 'translate-failed',
          message: '输出被截断（达到输出上限）',
          details: { reason: 'truncated', usage: { inputTokens: 2000, outputTokens: 64 }, durationMs: 9000 },
        },
      }
    },
  })
  try {
    await openArticle(h, 'a')
    h.$('[data-rss-translate]').click()
    await h.waitFor(() => h.calls('translateBatch').length === 2, { label: '第二批在途' })
    h.$('[data-rss-translate]').click() // 停止：在途那批仍会跑完
    second.release()
    await h.waitFor(() => h.calls('translateBatch').length === 2 && translationOf(h)?.status === 'stopped', { label: '在途批落地并标停' })
    await h.settle()
    assert.equal(h.$(USAGE).textContent, '2100↑ 74↓ 10s',
      '停止不改变「这一批真的花掉了」：失败信封的用量照累')
    assert.equal(h.calls('translateBatch').length, 2, '停止后不再发新批')
  } finally {
    h.cleanup()
  }
})
