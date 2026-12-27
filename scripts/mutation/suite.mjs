/**
 * 套件执行与判定：跑一次 node --test、把结果分成 caught / survived / crashed、从输出里反查 judge 文件。
 *
 * 这里的函数同时被**主进程**（基线、fast）与**worker 模板**（`worker.mjs` 用
 * Function.prototype.toString 注入）使用：所以它们必须自包含 —— 自由变量只能来自 worker 模板
 * 里那段 require 头与序列化常量（`buildSuiteCommand` 依赖 readdirSync/path 与三个 SUITE_*；
 * `runSuite` 依赖 execFileSync；`runSuiteAsync` 依赖 spawn/killProcessGroup）。
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { SUITE_CONCURRENCY, SUITE_HEAP_MB, SUITE_TIMEOUT_MS } from './host.mjs'

// 全量基线的重文件优先级（LPT）：重文件先启动可显著压低并发尾延迟。
const HEAVY_BASE_TESTS = [
  'scroll-dom.test.mjs',
  'settings-page-dom.test.mjs',
  'client-bundle.test.mjs',
  'store-sqlite.test.mjs',
  'refresh.test.mjs',
  'overview-scale.test.mjs',
  'nav-persistence.test.mjs',
  'tools.test.mjs',
]

// judge 文件快→慢排序：fail-fast 时把重型 DOM / 规模套件排到最后，尽量在轻量 judge 里提前抓到。
const HEAVY_JUDGE_RANK = new Map([
  ['scroll-dom.test.mjs', 90],
  ['settings-page-dom.test.mjs', 80],
  ['overview-scale.test.mjs', 75],
  ['notice-dom.test.mjs', 65],
  ['explore-view-dom.test.mjs', 60],
  ['translate-failure.test.mjs', 55],
  ['translate-view.test.mjs', 55],
  ['translate-abort.test.mjs', 50],
  ['translate-confirm.test.mjs', 45],
  ['translate-progress.test.mjs', 45],
  ['backfill-dom.test.mjs', 40],
  ['client-bundle.test.mjs', 30],
])

export function orderJudgesFastFirst(files) {
  return [...files].sort((a, b) => {
    const ba = path.posix.basename(a)
    const bb = path.posix.basename(b)
    const ra = HEAVY_JUDGE_RANK.get(ba) ?? 10
    const rb = HEAVY_JUDGE_RANK.get(bb) ?? 10
    return ra !== rb ? ra - rb : ba.localeCompare(bb)
  })
}

// 同步与异步执行共用同一套命令行、堆上限与超时配置，避免两条路径参数漂移。
export function buildSuiteCommand(root, spec) {
  // baseline 可以传更宽的 timeout：worker 副本要同时跑完整的测试套件，
  // 若与其它 worker 的变异套件争 CPU，120s 可能偶发超时；超时会被误判成「副本基线红」。
  const timeoutMs = typeof spec?.timeoutMs === 'number' ? spec.timeoutMs : SUITE_TIMEOUT_MS
  const concurrency = typeof spec?.concurrency === 'number' && spec.concurrency > 0 ? spec.concurrency : SUITE_CONCURRENCY
  const files = spec?.files
  // 测试名过滤（P1）：judgeTests 是**子串**，node 的 --test-name-pattern 按正则吃，所以逐个转义。
  const patterns = (spec?.patterns ?? []).map((name) => String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  // 显式文件列表：不经过 shell，就没有引号转义这一层（测试名里有 ：+ ? ( ) 这些字符）。
  let targets
  if (files !== undefined) {
    targets = files
  } else {
    const all = readdirSync(path.join(root, "tests")).filter((name) => name.endsWith(".test.mjs")).sort()
    const heavySet = new Set(HEAVY_BASE_TESTS)
    const ordered = [...HEAVY_BASE_TESTS.filter((name) => all.includes(name)), ...all.filter((name) => !heavySet.has(name))]
    targets = ordered.map((name) => "tests/" + name)
  }
  const argv = ["--test", "--test-concurrency=" + concurrency]
  if (spec?.isolation === 'none') argv.push('--test-isolation=none')
  for (const pattern of patterns) argv.push("--test-name-pattern=" + pattern)
  argv.push(...targets)
  // 子进程显式带上堆上限：NODE_OPTIONS 会被 execSync → node → node --test 三层原样继承
  // （实测：父设 512 时孙进程 heap_size_limit 也是 704 MB）。继承来的堆上限必须先**摘掉**再追加——
  // 只靠「后面的覆盖前面的」虽然实测有效（4096+1024 ⇒ 1216 MB），但那依赖 V8 的取值次序，太脆。
  const inherited = (process.env.NODE_OPTIONS ?? '').replace(/--max-old-space-size=\d+/g, '').trim()
  const nodeOptions = (inherited + ' --max-old-space-size=' + SUITE_HEAP_MB).trim()
  const env = { ...process.env, NODE_OPTIONS: nodeOptions }
  // 摘除测试运行器上下文：避免嵌套调用 node --test 时走子上下文输出格式或空转跳过（docs/pitfalls.md §2.14）。
  delete env.NODE_TEST_CONTEXT
  return { argv, timeoutMs, env }
}

// 杀掉整个进程组（非 Windows）：worker.terminate() 杀不掉 execFileSync 拉起的 node --test 子进程树。
export function killProcessGroup(pid, signal = 'SIGKILL') {
  if (!Number.isInteger(pid) || pid <= 0) return
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal)
      return
    } catch (error) {
      if (error && error.code === 'ESRCH') return
    }
  }
  try {
    process.kill(pid, signal)
  } catch (error) {
    if (error && error.code === 'ESRCH') return
  }
}

// 「跑一次套件」（同步版，供主进程基线与 fast 模式使用）。root 参数化（隔离副本跑副本、源目录跑基线）。
// spec 省缺 = 全量内环 glob；{ files } = 只跑这些文件；{ files, patterns } 再叠加测试名过滤（P1）。
// 为什么把测试名过滤放在这一层：runSuite 是 gate / fast / 基线三条路径共用的唯一执行点，
// 过滤只有落在这里，才不会出现「gate 跑一套、fast 跑另一套」的双份语义。
export function runSuite(root, spec) {
  const { argv, timeoutMs, env } = buildSuiteCommand(root, spec)
  try {
    const out = execFileSync(process.execPath, argv, { cwd: root, encoding: "utf8", maxBuffer: 128 * 1024 * 1024, timeout: timeoutMs, env })
    return { ok: true, out: out }
  } catch (error) {
    // 超时（SIGTERM 杀）也是「判定无效」：分类器见 timeout 标志记 crashed——红 ≠ 被抓住。
    // ⚠️ signal 要排除 null：正常非零退出的 error.signal 是 null 而不是 undefined（实测踩过：
    //    判式写成 !== undefined 时每一条正常的套件红都被误判成「套件超时」，138 条全 crashed）
    return { ok: false, timeout: error.killed === true || Boolean(error.signal), out: String(error.stdout || '') + String(error.stderr || '') }
  }
}

// 异步版套件执行（worker 线程专用）：detached 建独立进程组并上报 pid，确保超时 / 低内存终止时
// 能连同 node --test 的孙进程一并回收，而不是把子进程树留在内存里继续吃 RSS。
export function runSuiteAsync(root, spec, hooks) {
  const { argv, timeoutMs, env } = buildSuiteCommand(root, spec)
  const MAX_BUFFER = 128 * 1024 * 1024
  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let outBytes = 0
    const chunks = []
    let termTimer
    let killTimer
    const child = spawn(process.execPath, argv, {
      cwd: root,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const pid = child.pid
    if (pid !== undefined) hooks?.onSpawn?.(pid)
    const append = (chunk) => {
      if (outBytes >= MAX_BUFFER) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      const slice = buf.length > MAX_BUFFER - outBytes ? buf.subarray(0, MAX_BUFFER - outBytes) : buf
      chunks.push(slice)
      outBytes += slice.length
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    const cleanup = () => {
      clearTimeout(termTimer)
      clearTimeout(killTimer)
      if (pid !== undefined) hooks?.onExit?.(pid)
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    termTimer = setTimeout(() => {
      timedOut = true
      killProcessGroup(pid, 'SIGTERM')
      killTimer = setTimeout(() => killProcessGroup(pid, 'SIGKILL'), 1000)
      killTimer.unref?.()
    }, timeoutMs)
    child.on('error', (error) => {
      append(String(error?.message ?? error))
      finish({ ok: false, timeout: timedOut, out: Buffer.concat(chunks).toString('utf8') })
    })
    child.on('close', (code, signal) => {
      finish({
        ok: !timedOut && code === 0 && signal === null,
        timeout: timedOut || signal !== null,
        out: Buffer.concat(chunks).toString('utf8'),
      })
    })
  })
}

// 分类器：原 :1009-1023 逐字搬入（含三坑注释）。res.ok 参与 caught/survived 的区分，故入参是 res。
export function classify(res, m) {
  if (res.timeout) return 'crashed'
  const mutatedFile = m.file.split('/').pop()
  const outLines = res.out.split('\n')
  // ⚠️ `\\s+`（不是 `\\s*`）：见上面 ② 的两种列 0 形状。
  const errorAt = outLines.findIndex((line) => /^\s+(ReferenceError|SyntaxError):/.test(line))
  const stackMentionsMutatedFile = errorAt >= 0 && outLines
    .slice(Math.max(0, errorAt - 6), errorAt + 7)
    .some((line) => line.includes(mutatedFile))
  if (errorAt >= 0 && stackMentionsMutatedFile) return 'crashed'
  return res.ok ? 'survived' : 'caught'
}

// 进程内错误分类器（常驻热 worker 专用）：与 classify 保持同一语义——
// 仅当错误（或其 cause）是 SyntaxError / ReferenceError 且栈帧或加载 URL 提及被改文件名时才判 crashed。
export function classifyError(error, mutatedFile) {
  const base = path.posix.basename(mutatedFile)
  let current = error
  const seen = new Set()
  while (current !== null && current !== undefined && !seen.has(current)) {
    seen.add(current)
    const name = typeof current?.name === 'string' ? current.name : ''
    const stack = typeof current?.stack === 'string' ? current.stack : ''
    const msg = typeof current?.message === 'string' ? current.message : String(current)
    if ((name === 'ReferenceError' || name === 'SyntaxError') && (stack.includes(base) || msg.includes(base))) {
      return { verdict: 'crashed', crash: name }
    }
    current = current.cause
  }
  return { verdict: 'caught', crash: undefined }
}

// 崩溃错误名（打印用，与 classify 同一条错误行正则）。
export function crashName(res) {
  if (res.timeout) return res.deterministic === true ? '套件超时（确定性：重试仍超时）' : '套件超时'
  const hit = res.out.split('\n').find((line) => /^\s+(ReferenceError|SyntaxError):/.test(line))
  return (hit && hit.match(/\b(ReferenceError|SyntaxError)\b/) || [])[1] || '未知'
}

// 翻红 → 测试文件基名（去重排序）。gate 校准与 fast 消费同一份口径。
// 实测（2026-10-15 scratch 失败用例）：reporter 的 ✖ 行印的是**测试名**不是文件名；
// 文件名印在紧邻的「test at tests/…」行（失败汇总里在其上方 1 行）与断言栈帧里
// （file:///…/tests/foo.test.mjs:4:10）。⇒ 对每个 ✖ 行在 ±6 行窗口内就近找 tests/*.test.mjs
// 引用，先上后下（汇总节的 at 行在上；就地节的栈帧在下）。
export function judgesFromFails(out) {
  const lines = out.split('\n')
  const judges = new Set()
  lines.forEach((line, i) => {
    if (!/^\s*✖/.test(line)) return
    for (let d = 1; d <= 6; d++) {
      for (const j of [i - d, i + d]) {
        if (j < 0 || j >= lines.length) continue
        const m = lines[j].match(/tests\/([\w.-]+\.test\.mjs)/)
        if (m) { judges.add(m[1]); d = 7; break }
      }
    }
  })
  return [...judges].sort()
}

// 判据入口（gate 与 fast 共享）：judges（文件级，权威）+ 可选 judgeTests（测试名子串）。
// 漂移校验必须在跑之前做：node --test 在 pattern 0 命中时照样报 pass。
// 除 judge 文件本身外，也扫描 tests/helpers/*.mjs 里的共享契约名（`name: '...'` / `name: "..."`）。
export function judgeSpec(root, m) {
  const declared = [...new Set(m.judges ?? [])]
  if (declared.length === 0) return undefined
  const files = declared.filter((f) => existsSync(path.join(root, 'tests', f)))
  if (files.length !== declared.length) return undefined
  const patterns = (m.judgeTests ?? []).filter((name) => typeof name === 'string' && name.length > 0)
  if (patterns.length === 0) return { files: files.map((f) => 'tests/' + f), patterns: [], drift: false }
  const sources = files.map((f) => readFileSync(path.join(root, 'tests', f), 'utf8'))
  const helpersDir = path.join(root, 'tests', 'helpers')
  if (existsSync(helpersDir)) {
    for (const entry of readdirSync(helpersDir)) {
      if (entry.endsWith('.mjs')) sources.push(readFileSync(path.join(helpersDir, entry), 'utf8'))
    }
  }
  const missing = patterns.filter((name) => !sources.some((src) =>
    src.includes("test('" + name + "'")
    || src.includes('test("' + name + '"')
    || src.includes("name: '" + name + "'")
    || src.includes('name: "' + name + '"')))
  if (missing.length > 0) return { files: files.map((f) => 'tests/' + f), patterns: [], drift: true, missing }
  return { files: files.map((f) => 'tests/' + f), patterns, drift: false }
}
