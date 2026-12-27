/**
 * translateBatch 端点（R7 01，spec §5.1 / §4.7 / 验收 8）。
 *
 * 全部用 `createDispatch` + 假 `translateServices`：这条链路的宿主侧不读库、不认条目 id，
 * 所以桩 store 只需要存在（端点若碰它，说明纯函数式契约被破坏了）。假 llm 的 `stream()`
 * 返回异步块序列，超时用例用「永不 resolve 的流 + 20ms deadline」——不 sleep 60 秒。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDispatch } from '../lib/endpoints.js'
import { Config } from '../lib/config.js'
import { maxTokensFor, translateBatch } from '../lib/translate.js'

const STORE = {}

function dispatchWith({ services, deadlineMs } = {}) {
  // R7 02 起可用性 / 路由探测要求「目录里确有默认路由」：回落到会话默认时
  // modelCatalog().default 必须存在（spec §4.4）。这里给所有用例一份最小会话目录；
  // 单测要覆盖「没有默认路由」时在 services 里显式传 sessionController 覆盖它。
  const withSession = {
    sessionController: { modelCatalog: async () => ({ default: { provider: 'p', model: 'm' } }) },
    ...services,
  }
  return createDispatch({
    config: Config({}),
    log: () => {},
    ready: () => STORE,
    refreshNow: async () => ({ outcome: 'not-ready', attempted: 0, total: 0 }),
    lastRefreshCompletedAt: () => undefined,
    articleAttempts: new Map(),
    ...(services === undefined ? {} : { translateServices: () => withSession }),
    ...(deadlineMs === undefined ? {} : { translateDeadlineMs: deadlineMs }),
  })
}

/** 假 llm：记录收到的 GenerateOptions，按给定块序列流式返回；never = 之后永不结束。 */
function fakeLlm(chunks, { never = false } = {}) {
  const calls = []
  return {
    calls,
    listProviders: () => [{ id: 'p' }],
    listModels: async () => [{ id: 'm', reasoning: { efforts: [{ id: 'low' }] } }],
    stream(options) {
      calls.push(options)
      return (async function* stream() {
        for (const chunk of chunks) yield chunk
        if (never) await new Promise(() => {})
      })()
    },
  }
}

const route = () => ({ currentSelection: () => ({ provider: 'p', model: 'm' }) })

function textChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...[...text].reduce((parts, char) => {
      const last = parts[parts.length - 1]
      if (last !== undefined && last.length < 8) last.push(char)
      else parts.push([char])
      return parts
    }, []).map((part) => ({ type: 'text-delta', index: 0, text: part.join('') })),
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

const PAYLOAD = {
  target: 'zh-CN',
  title: 'Hello',
  items: [
    { id: 'b0', text: 'Hello' },
    { id: 'b2', text: 'World' },
  ],
}

test('maxTokensFor：max(4000, min(ceil(chars/4)*4+1200, 64000))', () => {
  assert.equal(maxTokensFor(0), 4000)
  assert.equal(maxTokensFor(1234), 4000)
  assert.equal(maxTokensFor(4000), 5200)
  assert.equal(maxTokensFor(100000), 64000)
})

test('正常返回：模型流拼成 JSON 后按 b 下标还原，回包带 model / title / items', async () => {
  const reply = JSON.stringify({
    title: '你好',
    items: [{ id: 'b0', text: '你好世界' }, { id: 'b2', text: '世界' }],
  })
  const llm = fakeLlm(textChunks(reply))
  const dispatch = dispatchWith({ services: { llm, agentDefaultModel: route() } })
  const result = await dispatch('translateBatch', PAYLOAD)
  assert.equal(result.ok, true, JSON.stringify(result))
  // TR-03 起回包多了 durationMs（真实墙钟）；其余字段逐个钉住，避免整份 deepEqual 把新字段当成噪声。
  assert.deepEqual(result.value, {
    model: 'm',
    title: '你好',
    items: [{ id: 'b0', text: '你好世界' }, { id: 'b2', text: '世界' }],
    durationMs: result.value.durationMs,
  })
  assert.equal(typeof result.value.durationMs, 'number')
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].provider, 'p')
  assert.equal(llm.calls[0].model, 'm')
  assert.match(llm.calls[0].system, /Simplified Chinese/, 'prompt 必须使用语言表的英文语言名')
  const prompt = llm.calls[0].messages[0].content[0].text
  // 2026-11-25 真机实测：适配器会丢掉 system，所以指令必须在 user 消息里，payload 放最后。
  assert.match(prompt, /You are a translation engine/)
  assert.match(prompt, /Output JSON only/, 'user 消息必须明确只输出 JSON、不要解释')
  assert.match(prompt, /b0/)
  assert.match(prompt, /World/)
  assert.ok(prompt.indexOf('Output JSON only') < prompt.indexOf('{"title":"Hello"'), '指令在 payload 之前，payload 放最后')
  assert.ok(prompt.trimEnd().endsWith('}]}'), 'payload 之后不许再跟说明文字')
  assert.equal(typeof llm.calls[0].maxTokens, 'number')
})

test('编号错位（回包多出 b9）⇒ 整批失败，绝不把错位译文贴到别的段落', async () => {
  const reply = JSON.stringify({
    items: [{ id: 'b0', text: '你好世界' }, { id: 'b9', text: '错位' }],
  })
  const llm = fakeLlm(textChunks(reply))
  const dispatch = dispatchWith({ services: { llm, agentDefaultModel: route() } })
  const result = await dispatch('translateBatch', PAYLOAD)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'translate-failed')
  assert.equal(result.error.details.reason, 'empty')
  assert.equal(result.error.message, '模型没有返回可用译文')
})

test('空返回（流里没有文本）⇒ translate-failed / empty', async () => {
  const llm = fakeLlm([{ type: 'finish', reason: { kind: 'stop' } }])
  const dispatch = dispatchWith({ services: { llm, agentDefaultModel: route() } })
  const result = await dispatch('translateBatch', PAYLOAD)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'translate-failed')
  assert.equal(result.error.details.reason, 'empty')
})

test('没有 llm 服务 ⇒ translate-failed / unavailable（不是插件加载失败）', async () => {
  const dispatch = dispatchWith({ services: { agentDefaultModel: route() } })
  const result = await dispatch('translateBatch', PAYLOAD)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'translate-failed')
  assert.equal(result.error.details.reason, 'unavailable')
  assert.equal(result.error.message, '模型未挂载或无可用路由')
})

test('60s deadline 可注入：永不结束的流在 20ms 后回 timeout，而不是挂住', async () => {
  const llm = fakeLlm([], { never: true })
  const dispatch = dispatchWith({ services: { llm, agentDefaultModel: route() }, deadlineMs: 20 })
  const started = Date.now()
  const result = await dispatch('translateBatch', PAYLOAD)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'translate-failed')
  assert.equal(result.error.details.reason, 'timeout')
  assert.equal(result.error.message, '超时（60s）')
  assert.ok(Date.now() - started < 1000, '必须真的按注入的 deadline 返回，不能等 60s')
})

test('路由解析也受 deadline 约束：listModels 挂起时回 timeout，不挂住', async () => {
  // 2026-11-26 评审修复：旧实现先 resolveTranslateRoute 再启动 timer，`listModels` 挂住时
  // 60s 承诺失效；这里用 20ms 注入 deadline，确认路由探测也在 deadline 内。
  let release
  const hanging = new Promise((resolve) => { release = resolve })
  const llm = {
    listProviders: () => [{ id: 'p' }],
    listModels: async () => await hanging,
    stream: () => { throw new Error('路由都没解析出来，不该走到 stream') },
  }
  const dispatch = dispatchWith({ services: { llm, agentDefaultModel: route() }, deadlineMs: 20 })
  const started = Date.now()
  const result = await dispatch('translateBatch', PAYLOAD)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'translate-failed')
  assert.equal(result.error.details.reason, 'timeout')
  assert.ok(Date.now() - started < 1000, '必须真的按注入的 deadline 返回，不能等 60s')
  release([{ id: 'm' }])
})

test('输出被截断（finish=max-tokens）⇒ translate-failed / truncated', async () => {
  const partial = '{"items":[{"id":"b0","text":"你好'
  const llm = fakeLlm([
    { type: 'text-delta', index: 0, text: partial },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ])
  const dispatch = dispatchWith({ services: { llm, agentDefaultModel: route() } })
  const result = await dispatch('translateBatch', PAYLOAD)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'translate-failed')
  assert.equal(result.error.details.reason, 'truncated')
})

test('入参拒绝：空 items / 重复 id 一律 bad-request，且不触达模型', async () => {
  const llm = fakeLlm(textChunks('{}'))
  const dispatch = dispatchWith({ services: { llm, agentDefaultModel: route() } })
  for (const payload of [
    { target: 'zh-CN', items: [] },
    { target: 'zh-CN', items: [{ id: 'b0', text: 'a' }, { id: 'b0', text: 'b' }] },
    { target: 'xx', items: [{ id: 'b0', text: 'a' }] },
  ]) {
    const result = await dispatch('translateBatch', payload)
    assert.equal(result.ok, false, JSON.stringify(payload))
    assert.equal(result.error.code, 'bad-request', JSON.stringify(payload))
  }
  assert.equal(llm.calls.length, 0, '坏入参必须在触达模型之前被拒')
})

test('system 被适配器丢弃也能工作：指令与请求 JSON 都在 user 消息里（2026-11-25 真机 wb 实测）', async () => {
  const reply = JSON.stringify({ items: [{ id: 'b0', text: '你好世界' }] })
  const llm = fakeLlm(textChunks(reply))
  const dispatch = dispatchWith({ services: { llm, agentDefaultModel: route() } })
  // 假适配器只读 user（与真机那条 wb/deepseek-v4.1-flash 的行为一致：system 根本没到模型）。
  const result = await dispatch('translateBatch', { target: 'zh-CN', items: [{ id: 'b0', text: 'Hello' }] })
  assert.equal(result.ok, true, JSON.stringify(result))
  const user = llm.calls[0].messages[0].content[0].text
  assert.match(user, /You are a translation engine/, '指令必须不依赖 system 也能到达模型')
  assert.match(user, /Return only a JSON object/)
  assert.match(user, /"items":\[\{"id":"b0","text":"Hello"\}\]/, '请求 JSON 必须原样在 user 里')
})

// ─── TR-03 翻译用量：宿主侧从 LLM 流读出 usage，经回包 / 失败信封透传 ───

/** 一块宿主 usage（照 `TokenUsage` 的真实形状多给两个**必须被忽略**的字段）。 */
function usageChunk(inputTokens, outputTokens, cache = {}) {
  return {
    type: 'usage',
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      reasoningTokens: 0,
      ...cache,
    },
  }
}

/** 文本块 + 结尾 finish；usage 由调用方插在 finish 之前（适配器约定）。 */
function chunksWithUsage(text, usage) {
  const chunks = textChunks(text)
  return [...chunks.slice(0, -1), ...(usage === undefined ? [] : [usage]), chunks[chunks.length - 1]]
}

test('TR-03 用量透传：流里的 usage 进成功回包，只留输入的四个消费字段', async () => {
  const reply = JSON.stringify({ items: [{ id: 'b0', text: '你好' }, { id: 'b2', text: '世界' }] })
  const llm = fakeLlm(chunksWithUsage(reply, usageChunk(8230, 1540, { cacheReadTokens: 6100, cacheWriteTokens: 12 })))
  const dispatch = dispatchWith({ services: { llm, agentDefaultModel: route() } })
  const result = await dispatch('translateBatch', PAYLOAD)
  assert.equal(result.ok, true, JSON.stringify(result))
  // totalTokens / reasoningTokens 不进类型面：界面上没有它们的位置。
  assert.deepEqual(result.value.usage, {
    inputTokens: 8230,
    outputTokens: 1540,
    cacheReadTokens: 6100,
    cacheWriteTokens: 12,
  })
  assert.equal(typeof result.value.durationMs, 'number')
  assert.ok(result.value.durationMs >= 0, 'durationMs 是真实测量的非负数')
  // 「存在且为正」由受控时钟那条用例钉住（见文件末尾的 234ms 用例）。
})

test('TR-03 多块流：取最后一条形状合法的 usage，非法块不覆盖已有的', async () => {
  const reply = JSON.stringify({ items: [{ id: 'b0', text: '你好' }, { id: 'b2', text: '世界' }] })
  const llm = fakeLlm([
    ...textChunks(reply).slice(0, -1),
    usageChunk(1, 2),
    usageChunk(10, 20),
    // 适配器给了负数：整份不认，但**不能**因此把上一条合法值抹掉。
    { type: 'usage', usage: { inputTokens: -1, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const dispatch = dispatchWith({ services: { llm, agentDefaultModel: route() } })
  const result = await dispatch('translateBatch', PAYLOAD)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(result.value.usage, { inputTokens: 10, outputTokens: 20 })
})

test('TR-03 形状非法 ⇒ usage 缺席（不编零值）', async () => {
  const reply = JSON.stringify({ items: [{ id: 'b0', text: '你好' }, { id: 'b2', text: '世界' }] })
  for (const bad of [
    { type: 'usage', usage: { inputTokens: '12', outputTokens: 3 } },
    { type: 'usage', usage: { inputTokens: 12 } },
    // spec §4.1：「字段非非负有限数」⇒ 没有 usage。负数与 Infinity 各来一条。
    { type: 'usage', usage: { inputTokens: -1, outputTokens: 5 } },
    { type: 'usage', usage: { inputTokens: 12, outputTokens: Infinity } },
    { type: 'usage', usage: null },
    { type: 'usage' },
  ]) {
    const llm = fakeLlm(chunksWithUsage(reply, bad))
    const dispatch = dispatchWith({ services: { llm, agentDefaultModel: route() } })
    const result = await dispatch('translateBatch', PAYLOAD)
    assert.equal(result.ok, true, JSON.stringify(bad) + ' ' + JSON.stringify(result))
    assert.equal('usage' in result.value, false, JSON.stringify(bad))
  }
})

test('TR-03 失败批用量（拍板 A）：truncated / empty 的 details 带 usage，timeout 不带', async () => {
  // truncated：流已结束、usage 已到手 —— 这是单批最贵的形态（D15 预算可达 64k）。
  const truncatedLlm = fakeLlm([
    { type: 'text-delta', index: 0, text: '{"items":[{"id":"b0","text":"你好' },
    usageChunk(6000, 64000, { cacheReadTokens: 5000 }),
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ])
  const truncated = await dispatchWith({ services: { llm: truncatedLlm, agentDefaultModel: route() } })('translateBatch', PAYLOAD)
  assert.equal(truncated.ok, false)
  assert.equal(truncated.error.details.reason, 'truncated')
  assert.deepEqual(truncated.error.details.usage, { inputTokens: 6000, outputTokens: 64000, cacheReadTokens: 5000 })
  assert.equal(typeof truncated.error.details.durationMs, 'number')
  assert.equal(truncated.error.message, '输出被截断（达到输出上限）', '错误码与顶层文案不动')

  // empty：流走完但译文为空 —— 同样已经花掉。
  const emptyLlm = fakeLlm([usageChunk(100, 0), { type: 'finish', reason: { kind: 'stop' } }])
  const empty = await dispatchWith({ services: { llm: emptyLlm, agentDefaultModel: route() } })('translateBatch', PAYLOAD)
  assert.equal(empty.error.details.reason, 'empty')
  assert.deepEqual(empty.error.details.usage, { inputTokens: 100, outputTokens: 0 })

  // timeout：中途 abort，流没走完 —— 没有 usage，也不该编一个 durationMs。
  const hangingLlm = fakeLlm([], { never: true })
  const timeout = await dispatchWith({ services: { llm: hangingLlm, agentDefaultModel: route() }, deadlineMs: 20 })('translateBatch', PAYLOAD)
  assert.equal(timeout.error.details.reason, 'timeout')
  assert.equal('usage' in timeout.error.details, false)
  assert.equal('durationMs' in timeout.error.details, false)
})

test('TR-03 durationMs：从发起 stream 到 finish 的墙钟，受控时钟钉（不含路由探测）', async () => {
  const reply = JSON.stringify({ items: [{ id: 'b0', text: '你好' }, { id: 'b2', text: '世界' }] })
  const ticks = [1000, 1234]
  const result = await translateBatch(PAYLOAD, {
    services: {
      llm: fakeLlm(textChunks(reply)),
      sessionController: { modelCatalog: async () => ({ default: { provider: 'p', model: 'm' } }) },
      agentDefaultModel: route(),
    },
    now: () => ticks.shift() ?? 1234,
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.value.durationMs, 234)
  assert.ok(result.value.durationMs > 0, 'spec §5：durationMs 存在且为正')
})

test('M9 外部 signal 提前中止时返回 cancelled（而非 timeout）', async () => {
  const external = new AbortController()
  const hangingLlm = fakeLlm([], { never: true })
  const pending = translateBatch(PAYLOAD, {
    services: {
      llm: hangingLlm,
      sessionController: { modelCatalog: async () => ({ default: { provider: 'p', model: 'm' } }) },
      agentDefaultModel: route(),
    },
    deadlineMs: 5000,
    signal: external.signal,
  })
  setTimeout(() => external.abort(), 15)
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'cancelled', '外部取消必须区分于模型 timeout')
})
