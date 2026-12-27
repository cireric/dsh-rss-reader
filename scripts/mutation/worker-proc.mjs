/**
 * 常驻热变异 worker 进程（由 scripts/mutation/worker.mjs 通过 child_process.fork 启动）。
 *
 * 为什么用「独立 OS 进程 + 内存级变异注入」替代「每条变异 spawn node --test」：
 *   1. 每个 worker 严格是 1 个 Node 进程，消除 node --test 孙进程乘法，10 核机可安全并发；
 *   2. Path A（lib/client.js，183 条）：拦截 fs.readFileSync / fs.promises.readFile，
 *      测试文件与 jsdom / React / V8 JIT 只加载一次并常驻热缓存（hotRegistries）；
 *   3. Path B（Host ESM，326 条）：使用 Node 原生 module.registerHooks 对 lib/ 与 tests/
 *      附加 ?mut=<seq> 并在内存返回变异源码，第三方依赖（zod / fast-xml-parser / node:sqlite）
 *      全程只加载一次；
 *   4. 全程不修改源目录磁盘文件；遇到崩溃、afterEach 失败、未捕获异常、ESM 计数或堆上限时
 *      回报 shouldRecycle=true，由主进程优雅销毁并重启。
 */
import fs from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ROOT, WORKER_MAX_ESM_MUTATIONS, WORKER_RECYCLE_HEAP_MB } from './host.mjs'
import { classifyError, orderJudgesFastFirst } from './suite.mjs'

const LIB_URL_PREFIX = pathToFileURL(path.join(ROOT, 'lib') + path.sep).href
const TESTS_URL_PREFIX = pathToFileURL(path.join(ROOT, 'tests') + path.sep).href
const CLIENT_BUNDLE_ABS = path.resolve(ROOT, 'lib/client.js')
const SKIP_SIGNAL = Symbol('mutation-skip-test')

// ── 内存文件读取覆盖（必须在 import 任何测试文件之前装配）────────────────────
const activeFileOverride = { absPath: null, content: null }
const origReadFileSync = fs.readFileSync.bind(fs)
const origPromisesReadFile = fs.promises.readFile.bind(fs.promises)

function resolveReadTarget(target) {
  if (typeof target === 'string') return path.resolve(target)
  if (target instanceof URL) return path.resolve(fileURLToPath(target))
  if (Buffer.isBuffer(target)) return path.resolve(target.toString('utf8'))
  return null
}

function encodeOverride(content, options) {
  const encoding = typeof options === 'string'
    ? options
    : (options && typeof options === 'object' ? options.encoding : undefined)
  if (encoding === undefined || encoding === null) return Buffer.from(content, 'utf8')
  const norm = String(encoding).toLowerCase()
  if (norm === 'utf8' || norm === 'utf-8') return content
  return Buffer.from(content, 'utf8').toString(encoding)
}

fs.readFileSync = function patchedReadFileSync(target, options) {
  if (activeFileOverride.absPath !== null) {
    const abs = resolveReadTarget(target)
    if (abs !== null && abs === activeFileOverride.absPath) {
      return encodeOverride(activeFileOverride.content, options)
    }
  }
  return origReadFileSync(target, options)
}

fs.promises.readFile = async function patchedPromisesReadFile(target, options) {
  if (activeFileOverride.absPath !== null) {
    const abs = resolveReadTarget(target)
    if (abs !== null && abs === activeFileOverride.absPath) {
      return encodeOverride(activeFileOverride.content, options)
    }
  }
  return origPromisesReadFile(target, options)
}

syncBuiltinESMExports()

// ── 内存测试注册表 & 虚拟 node:test / node:assert/strict ─────────────────────
let currentRegistry = null
let activeEsmMutation = null

function createRegistry() {
  return { tests: [], before: [], after: [], beforeEach: [], afterEach: [] }
}

function normalizeTestArgs(name, optsOrFn, maybeFn) {
  if (typeof name === 'function') return { name: name.name || 'anonymous', opts: {}, fn: name }
  if (typeof optsOrFn === 'function') return { name: String(name), opts: {}, fn: optsOrFn }
  return { name: String(name), opts: optsOrFn ?? {}, fn: maybeFn }
}

globalThis.__MUT_TEST_HOOK__ = {
  register(name, optsOrFn, maybeFn) {
    if (currentRegistry === null) return
    currentRegistry.tests.push(normalizeTestArgs(name, optsOrFn, maybeFn))
  },
  before(fn) { if (currentRegistry !== null && typeof fn === 'function') currentRegistry.before.push(fn) },
  after(fn) { if (currentRegistry !== null && typeof fn === 'function') currentRegistry.after.push(fn) },
  beforeEach(fn) { if (currentRegistry !== null && typeof fn === 'function') currentRegistry.beforeEach.push(fn) },
  afterEach(fn) { if (currentRegistry !== null && typeof fn === 'function') currentRegistry.afterEach.push(fn) },
}

const VIRTUAL_NODE_TEST_SRC = [
  'const h = globalThis.__MUT_TEST_HOOK__;',
  'export function test(name, optsOrFn, maybeFn) { h.register(name, optsOrFn, maybeFn); }',
  'export const it = test;',
  'export function describe(name, optsOrFn, maybeFn) { const fn = typeof optsOrFn === "function" ? optsOrFn : maybeFn; if (typeof fn === "function") fn(); }',
  'export const suite = describe;',
  'export function before(fn) { h.before(fn); }',
  'export function after(fn) { h.after(fn); }',
  'export function beforeEach(fn) { h.beforeEach(fn); }',
  'export function afterEach(fn) { h.afterEach(fn); }',
  'export default test;',
].join('\n')

// 避免 node:assert 在 jsdom 节点相等性断言失败时触发 util.inspect 遍历 React Fiber 图
//（基线实测单条变异因此卡死 16–21 秒，见 docs/pitfalls.md §2.8）。断言真伪判据与原生完全一致。
const VIRTUAL_ASSERT_STRICT_SRC = [
  'import origAssert, { AssertionError } from "node:assert/strict?raw=1";',
  'function isDomLike(value) {',
  '  return typeof value === "object" && value !== null && typeof value.nodeType === "number";',
  '}',
  'function formatShort(value) {',
  '  if (value === null) return "null";',
  '  if (value === undefined) return "undefined";',
  '  if (isDomLike(value)) {',
  '    const tag = typeof value.tagName === "string" ? value.tagName : String(value.nodeName || "Node");',
  '    return "[DOMNode <" + tag + ">]";',
  '  }',
  '  if (typeof value === "string") return JSON.stringify(value.slice(0, 80));',
  '  return typeof value;',
  '}',
  'function safeEqual(actual, expected, message) {',
  '  if (Object.is(actual, expected)) return;',
  '  if (isDomLike(actual) || isDomLike(expected)) {',
  '    if (message instanceof Error) throw message;',
  '    const detail = message ? String(message) : "Expected values to be strictly equal: " + formatShort(actual) + " !== " + formatShort(expected);',
  '    throw new AssertionError({ message: detail, operator: "strictEqual", actual: formatShort(actual), expected: formatShort(expected), stackStartFn: safeEqual });',
  '  }',
  '  return origAssert.strictEqual(actual, expected, message);',
  '}',
  'function safeNotEqual(actual, expected, message) {',
  '  if (!Object.is(actual, expected)) return;',
  '  if (isDomLike(actual)) {',
  '    if (message instanceof Error) throw message;',
  '    const detail = message ? String(message) : "Expected values not to be strictly equal: " + formatShort(actual);',
  '    throw new AssertionError({ message: detail, operator: "notStrictEqual", actual: formatShort(actual), expected: formatShort(expected), stackStartFn: safeNotEqual });',
  '  }',
  '  return origAssert.notStrictEqual(actual, expected, message);',
  '}',
  'const wrapped = Object.assign((value, message) => origAssert(value, message), origAssert, {',
  '  equal: safeEqual,',
  '  strictEqual: safeEqual,',
  '  notEqual: safeNotEqual,',
  '  notStrictEqual: safeNotEqual,',
  '});',
  'export { AssertionError };',
  'export const ok = origAssert.ok;',
  'export const equal = safeEqual;',
  'export const strictEqual = safeEqual;',
  'export const notEqual = safeNotEqual;',
  'export const notStrictEqual = safeNotEqual;',
  'export const deepEqual = origAssert.deepEqual;',
  'export const deepStrictEqual = origAssert.deepStrictEqual;',
  'export const notDeepEqual = origAssert.notDeepEqual;',
  'export const notDeepStrictEqual = origAssert.notDeepStrictEqual;',
  'export const match = origAssert.match;',
  'export const doesNotMatch = origAssert.doesNotMatch;',
  'export const throws = origAssert.throws;',
  'export const doesNotThrow = origAssert.doesNotThrow;',
  'export const rejects = origAssert.rejects;',
  'export const doesNotReject = origAssert.doesNotReject;',
  'export const fail = origAssert.fail;',
  'export const ifError = origAssert.ifError;',
  'export default wrapped;',
].join('\n')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'node:test') {
      return { url: 'inproc:node-test', shortCircuit: true }
    }
    if (specifier === 'node:assert/strict') {
      return { url: 'inproc:assert-strict', shortCircuit: true }
    }
    if (specifier === 'node:assert/strict?raw=1') {
      return nextResolve('node:assert/strict', context)
    }
    const res = nextResolve(specifier, context)
    if (activeEsmMutation !== null && (res.url.startsWith(LIB_URL_PREFIX) || res.url.startsWith(TESTS_URL_PREFIX))) {
      const baseUrl = res.url.split('?')[0]
      return { ...res, url: baseUrl + '?mut=' + activeEsmMutation.seq }
    }
    return res
  },
  load(url, context, nextLoad) {
    if (url === 'inproc:node-test') {
      return { format: 'module', source: VIRTUAL_NODE_TEST_SRC, shortCircuit: true }
    }
    if (url === 'inproc:assert-strict') {
      return { format: 'module', source: VIRTUAL_ASSERT_STRICT_SRC, shortCircuit: true }
    }
    if (activeEsmMutation !== null && url.split('?')[0] === activeEsmMutation.targetUrl) {
      return { format: 'module', source: activeEsmMutation.mutatedSource, shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

// ── 缓存与执行逻辑 ───────────────────────────────────────────────────────────
const originalSourceCache = new Map()
const hotRegistries = new Map()
let esmSeq = 0
let esmRunsInWorker = 0

function readOriginalSource(absPath) {
  let text = originalSourceCache.get(absPath)
  if (text === undefined) {
    text = origReadFileSync(absPath, 'utf8')
    originalSourceCache.set(absPath, text)
  }
  return text
}

function matchesPatterns(name, patterns) {
  if (patterns.length === 0) return true
  return patterns.some((pattern) => name.includes(pattern))
}

function hasSubtestCall(fn) {
  return typeof fn === 'function' && fn.length >= 1 && fn.toString().includes('.test(')
}

async function runRegistry(reg, { judgeBase, patterns, failFast, mutatedFile }) {
  let executedCount = 0
  let crashed = null
  const fails = []
  let dirty = false

  const runHooks = async (hooks) => {
    for (const hook of hooks) {
      await hook()
    }
  }

  const runAfterEach = async () => {
    for (const hook of reg.afterEach) {
      try {
        await hook()
      } catch {
        dirty = true
      }
    }
  }

  const selectedTests = reg.tests.filter((entry) => {
    if (entry.opts?.skip) return false
    if (typeof entry.fn !== 'function') return false
    const parentMatched = matchesPatterns(entry.name, patterns)
    const canHaveSubtests = !parentMatched && patterns.length > 0 && hasSubtestCall(entry.fn)
    return parentMatched || canHaveSubtests
  })

  if (selectedTests.length === 0) {
    return { executedCount, fails, crashed, dirty, judgeBase }
  }

  let ranBefore = false
  try {
    if (reg.before.length > 0) {
      ranBefore = true
      try {
        await runHooks(reg.before)
      } catch (err) {
        dirty = true
        const c = classifyError(err, mutatedFile)
        if (c.verdict === 'crashed') crashed = c.crash
        fails.push('before hook')
        return { executedCount, fails, crashed, dirty, judgeBase }
      }
    }

    for (const entry of selectedTests) {
      const parentMatched = matchesPatterns(entry.name, patterns)
      const canHaveSubtests = !parentMatched && patterns.length > 0 && hasSubtestCall(entry.fn)

      const subtestFailures = []
      const testCtx = {
        name: entry.name,
        diagnostic() {},
        todo() {},
        skip() { throw SKIP_SIGNAL },
        mock: {},
        async test(subName, subOptsOrFn, subMaybeFn) {
          const sub = normalizeTestArgs(subName, subOptsOrFn, subMaybeFn)
          if (sub.opts?.skip) return
          if (patterns.length > 0 && !parentMatched && !matchesPatterns(sub.name, patterns)) return
          if (typeof sub.fn !== 'function') return
          executedCount += 1
          try {
            await sub.fn({ name: sub.name, diagnostic() {}, todo() {}, skip() { throw SKIP_SIGNAL }, mock: {} })
          } catch (err) {
            if (err === SKIP_SIGNAL) return
            const c = classifyError(err, mutatedFile)
            subtestFailures.push({ name: sub.name, ...c })
            if (failFast || c.verdict === 'crashed') throw err
          }
        },
      }

      const isSubtestContainer = canHaveSubtests
      if (!isSubtestContainer) executedCount += 1
      try {
        try {
          await runHooks(reg.beforeEach)
        } catch (hookErr) {
          dirty = true
          throw hookErr
        }
        await entry.fn(testCtx)
      } catch (err) {
        if (err !== SKIP_SIGNAL) {
          if (subtestFailures.length > 0) {
            for (const sf of subtestFailures) {
              if (sf.verdict === 'crashed') {
                crashed = sf.crash
                dirty = true
                fails.push(sf.name)
                return { executedCount, fails, crashed, dirty, judgeBase }
              }
              fails.push(sf.name)
            }
            if (failFast) return { executedCount, fails, crashed: null, dirty, judgeBase }
          } else {
            const c = classifyError(err, mutatedFile)
            if (c.verdict === 'crashed') {
              crashed = c.crash
              dirty = true
              fails.push(entry.name)
              return { executedCount, fails, crashed, dirty, judgeBase }
            }
            fails.push(entry.name)
            if (failFast) return { executedCount, fails, crashed: null, dirty, judgeBase }
          }
        }
      } finally {
        await runAfterEach()
      }

      if (subtestFailures.length > 0) {
        for (const sf of subtestFailures) {
          if (sf.verdict === 'crashed') {
            crashed = sf.crash
            dirty = true
            fails.push(sf.name)
            return { executedCount, fails, crashed, dirty, judgeBase }
          }
          fails.push(sf.name)
        }
        if (failFast) return { executedCount, fails, crashed: null, dirty, judgeBase }
      }
    }
  } finally {
    if (ranBefore || executedCount > 0) {
      for (const hook of reg.after) {
        try {
          await hook()
        } catch {
          dirty = true
        }
      }
    }
  }

  return { executedCount, fails, crashed, dirty, judgeBase }
}

async function runOneMutation(m, spec, failFast) {
  const startedAt = Date.now()
  const targetAbs = path.resolve(ROOT, m.file)
  const original = readOriginalSource(targetAbs)
  if (original.split(m.from).length - 1 !== 1) {
    return { id: m.id, status: 'unapplied', fails: [], judges: [], ms: Date.now() - startedAt, shouldRecycle: false }
  }
  const mutatedSource = original.replace(m.from, m.to)
  const isClientBundle = targetAbs === CLIENT_BUNDLE_ABS
  const patterns = spec?.patterns ?? []
  const rawFiles = spec?.files ?? []
  const files = failFast ? orderJudgesFastFirst(rawFiles) : rawFiles
  const envSnapshot = { ...process.env }

  let dirty = false
  let crashed = null
  let totalExecuted = 0
  const allFails = []
  const redJudges = new Set()
  const asyncErrors = []

  const onUnhandledRejection = (reason) => {
    dirty = true
    asyncErrors.push(reason)
  }
  const onUncaughtException = (err) => {
    dirty = true
    asyncErrors.push(err)
  }
  process.on('unhandledRejection', onUnhandledRejection)
  process.on('uncaughtException', onUncaughtException)

  activeFileOverride.absPath = targetAbs
  activeFileOverride.content = mutatedSource
  if (!isClientBundle) {
    esmSeq += 1
    esmRunsInWorker += 1
    activeEsmMutation = {
      seq: esmSeq,
      targetUrl: pathToFileURL(targetAbs).href,
      mutatedSource,
    }
  } else {
    activeEsmMutation = null
  }

  try {
    for (const relFile of files) {
      const judgeAbs = path.resolve(ROOT, relFile)
      const judgeBase = path.posix.basename(relFile)
      let reg
      if (isClientBundle) {
        reg = hotRegistries.get(judgeAbs)
        if (reg === undefined) {
          reg = createRegistry()
          currentRegistry = reg
          try {
            await import(pathToFileURL(judgeAbs).href)
            hotRegistries.set(judgeAbs, reg)
          } catch (err) {
            const c = classifyError(err, m.file)
            dirty = true
            crashed = c.crash ?? 'LoadError'
            allFails.push(judgeBase)
            redJudges.add(judgeBase)
            break
          } finally {
            currentRegistry = null
          }
        }
      } else {
        reg = createRegistry()
        currentRegistry = reg
        try {
          await import(pathToFileURL(judgeAbs).href + '?mut=' + esmSeq)
        } catch (err) {
          const c = classifyError(err, m.file)
          dirty = true
          if (c.verdict === 'crashed') {
            crashed = c.crash
            allFails.push(judgeBase)
            redJudges.add(judgeBase)
            break
          }
          // 加载期非 Syntax/Reference 异常也视为有效翻红，但仍回收污染 worker。
          allFails.push(judgeBase)
          redJudges.add(judgeBase)
          if (failFast) break
          continue
        } finally {
          currentRegistry = null
        }
      }

      const r = await runRegistry(reg, { judgeBase, patterns, failFast, mutatedFile: m.file })
      totalExecuted += r.executedCount
      if (r.dirty) dirty = true
      if (r.fails.length > 0) {
        redJudges.add(judgeBase)
        allFails.push(...r.fails)
      }
      if (r.crashed !== null) {
        crashed = r.crashed
        break
      }
      if (failFast && r.fails.length > 0) break
    }
    // 排空一次 immediate，捕获刚结束的异步未决拒绝。
    await new Promise((resolve) => setImmediate(resolve))
    if (crashed === null && allFails.length === 0 && asyncErrors.length > 0) {
      const c = classifyError(asyncErrors[0], m.file)
      if (c.verdict === 'crashed') crashed = c.crash
      else allFails.push('unhandled async error')
    }
  } finally {
    activeFileOverride.absPath = null
    activeFileOverride.content = null
    activeEsmMutation = null
    process.removeListener('unhandledRejection', onUnhandledRejection)
    process.removeListener('uncaughtException', onUncaughtException)
    for (const key of Object.keys(process.env)) {
      if (!(key in envSnapshot)) delete process.env[key]
    }
    for (const [key, value] of Object.entries(envSnapshot)) {
      if (process.env[key] !== value) process.env[key] = value
    }
  }

  let status
  if (crashed !== null) status = 'crashed'
  else if (allFails.length > 0) status = 'caught'
  else if (patterns.length > 0 && totalExecuted === 0) status = 'survived'
  else status = 'survived'

  const heapMb = process.memoryUsage().heapUsed / 1048576
  const shouldRecycle = dirty || esmRunsInWorker >= WORKER_MAX_ESM_MUTATIONS || heapMb > WORKER_RECYCLE_HEAP_MB
  const ms = Date.now() - startedAt
  return {
    id: m.id,
    status,
    crash: crashed ?? undefined,
    fails: allFails,
    judges: [...redJudges].sort(),
    narrowed: patterns.length > 0,
    ms,
    shouldRecycle,
    lastJudge: files[0] ?? '',
  }
}

process.on('message', async (msg) => {
  if (!msg || msg.type !== 'run') return
  try {
    const result = await runOneMutation(msg.mutation, msg.spec, msg.failFast === true)
    process.send?.({ type: 'result', ...result })
  } catch (err) {
    process.send?.({
      type: 'result',
      id: msg.mutation.id,
      status: 'crashed',
      crash: 'worker 内异常：' + (err instanceof Error ? err.message : String(err)),
      fails: [],
      judges: [],
      ms: 0,
      shouldRecycle: true,
    })
  }
})

process.send?.({ type: 'ready' })
