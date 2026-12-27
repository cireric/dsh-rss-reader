/**
 * 变异执行池：常驻热进程池（Path A/B）+ 隔离副本回退通道（Path C）。
 *
 * 为什么从「worker_threads + 每条变异 spawn node --test」改为「fork 常驻进程池」：
 *   - 旧架构每条变异冷起 node --test + 孙进程，525 条合计 ≥1154 次进程冷启动，
 *     且 10 核 16 GB 机器受进程树乘法限制常年只能开 1 worker；
 *   - 新架构每个 worker 严格是 1 个常驻 Node 进程，内存注入不碰源目录磁盘；
 *   - 主进程持有外部 watchdog（防同步死循环）、动态工作窃取 + judge 亲和调度、
 *     全局低内存看门狗与异常结果隔离复核（零误判）。
 */
import { fork } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HOST_FLOOR_MB, MUTATION_TIMEOUT_MS, ROOT, SUITE_HEAP_MB, hostFreeMB } from './host.mjs'
import { classify, crashName, judgeSpec, judgesFromFails, killProcessGroup, orderJudgesFastFirst, runSuiteAsync } from './suite.mjs'

const WORKER_PROC_PATH = fileURLToPath(new URL('./worker-proc.mjs', import.meta.url))

// 隔离副本骨架（docs/pitfalls.md §1.3：变异门槛绝不在源目录改 lib/）。
// .git / .worktrees 不拷（worktree 里是整份检出副本，拷了既慢又可能级联）。
export function seedWorkerCopy(workerRoot, root = ROOT) {
  // .gitignore 与 README.md 也在清单里：mutation-runner 与 R11 06 测试会读取它们。
  for (const entry of ['lib', 'tests', 'scripts', 'src', 'node_modules', 'package.json', '.gitignore', 'README.md']) {
    cpSync(path.join(root, entry), path.join(workerRoot, entry), { recursive: true, preserveTimestamps: true })
  }
}

// 应用一条变异（仅用于隔离副本，绝不用于源目录）。
// `from` 必须恰好命中一次，否则报未应用。
export function applyMutation(root, m) {
  const target = path.join(root, m.file)
  const original = readFileSync(target, 'utf8')
  if (original.split(m.from).length - 1 !== 1) return { ok: false, original }
  const mutated = original.replace(m.from, m.to)
  writeFileSync(target, mutated)
  return { ok: true, original }
}

// 大头在前：按文件前缀排序，供历史分桶接口及热队列 LPT 初始化复用。
const FILE_PREFIXES = ['lib/client.js', 'lib/store-sqlite.js', 'lib/refresh.js', 'lib/keys.js',
  'lib/retention.js', 'lib/store.js', 'lib/endpoints.js', 'lib/lifecycle.js', 'lib/identity-repair.js',
  'lib/feed/', 'lib/storage/', 'lib/article.js', 'lib/list-scroll.js', 'lib/index.js',
  'lib/domain.js', 'lib/shared.js', 'lib/subscribe.js', 'lib/config.js']

export function partitionMutations(mutations, n) {
  const rank = (file) => { const i = FILE_PREFIXES.findIndex((p) => file.startsWith(p)); return i === -1 ? FILE_PREFIXES.length : i }
  const sorted = [...mutations].sort((a, b) => rank(a.file) - rank(b.file))
  return Array.from({ length: n }, () => []).map((_, i) => sorted.filter((__, j) => j % n === i))
}

// 必须回退到隔离副本 + node --test 子进程的 16 条特殊变异：
//   - 目标非 lib/（如 scripts/verify-backup.mjs）
//   - 目标内部起 worker_threads（lib/search-worker.js）
//   - judge 文件自身起 child_process 子进程
const FALLBACK_JUDGES = new Set([
  'backup-verify.test.mjs',
  'display-window.test.mjs',
  'migration-author.test.mjs',
  'mutation-runner.test.mjs',
])
const FALLBACK_TARGETS = new Set([
  'lib/search-worker.js',
  'scripts/verify-backup.mjs',
])

export function isFallbackMutation(m) {
  if (!m.file.startsWith('lib/')) return true
  if (FALLBACK_TARGETS.has(m.file)) return true
  return (m.judges ?? []).some((judge) => FALLBACK_JUDGES.has(judge))
}

function workerEnv() {
  const inherited = (process.env.NODE_OPTIONS ?? '').replace(/--max-old-space-size=\d+/g, '').trim()
  const nodeOptions = (inherited + ' --max-old-space-size=' + SUITE_HEAP_MB).trim()
  const env = { ...process.env, NODE_OPTIONS: nodeOptions }
  delete env.NODE_TEST_CONTEXT
  return env
}

function primaryJudgeOf(m) {
  const judges = m.judges ?? []
  if (judges.length === 0) return ''
  return orderJudgesFastFirst(judges)[0]
}

function sortHotQueue(mutations) {
  // 大族（scroll-dom / client.js）先启动，避免高并发下重型变异落到队尾形成尾延迟。
  const priority = (m) => {
    const judges = m.judges ?? []
    if (judges.includes('scroll-dom.test.mjs')) return 0
    if (judges.includes('translate-failure.test.mjs') || judges.includes('translate-view.test.mjs')) return 1
    if (judges.includes('settings-page-dom.test.mjs') || judges.includes('notice-dom.test.mjs')) return 2
    if (m.file === 'lib/client.js') return 3
    if (judges.includes('overview-scale.test.mjs')) return 4
    return 5
  }
  return [...mutations].sort((a, b) => {
    const pa = priority(a)
    const pb = priority(b)
    if (pa !== pb) return pa - pb
    return primaryJudgeOf(a).localeCompare(primaryJudgeOf(b))
  })
}

function pickNextTask(queue, lastJudge) {
  if (queue.length === 0) return undefined
  if (lastJudge) {
    const idx = queue.findIndex((item) => {
      const m = item.mutation
      if (lastJudge === 'tests/scroll-dom.test.mjs' && (m.judges ?? []).includes('scroll-dom.test.mjs')) return true
      return 'tests/' + primaryJudgeOf(m) === lastJudge
    })
    if (idx >= 0) return queue.splice(idx, 1)[0]
  }
  return queue.shift()
}

function logResult(r) {
  if (r.status === 'unapplied') {
    console.log('  · ' + r.id.padEnd(26) + ' → unapplied')
  } else {
    console.log('  · ' + r.id.padEnd(26) + ' → ' + r.status + '（' + (r.ms ?? 0) + 'ms）')
  }
}

async function runFallbackBatch(mutations, { root, failFast, activePids, abortedRef }) {
  if (mutations.length === 0) return []
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'mutation-fallback-'))
  const results = []
  const hooks = {
    onSpawn: (pid) => activePids.add(pid),
    onExit: (pid) => activePids.delete(pid),
  }
  try {
    const copy = path.join(tmpRoot, 'c0')
    mkdirSync(copy, { recursive: true })
    seedWorkerCopy(copy, root)

    // 只校验本批回退变异涉及的 judge 文件基线；若存在 judges 缺失/失效条目则退回全量基线检查。
    const hasMissingJudge = mutations.some((m) => judgeSpec(copy, m) === undefined)
    const baseFiles = hasMissingJudge
      ? undefined
      : [...new Set(mutations.flatMap((m) => (m.judges ?? []).map((j) => 'tests/' + j)))].sort()
    const baseSpec = baseFiles !== undefined && baseFiles.length > 0
      ? { files: baseFiles, isolation: 'none', timeoutMs: 120_000 }
      : { isolation: 'none', timeoutMs: 120_000 }
    let base = await runSuiteAsync(copy, baseSpec, hooks)
    if (!base.ok && !abortedRef.aborted) {
      console.log('  · 副本基线红，重试一次…')
      base = await runSuiteAsync(copy, baseSpec, hooks)
    }
    if (!base.ok) {
      const firstFail = base.out.split('\n').filter((line) => /^\s*✖/.test(line)).slice(0, 3).join(' | ')
      const reason = base.timeout ? '副本基线超时' : '副本基线红'
      for (const m of mutations) {
        const r = { id: m.id, status: 'worker_error', crash: reason + (firstFail === '' ? '' : '：' + firstFail), fails: [], judges: [], ms: 0 }
        results.push(r)
        logResult(r)
      }
      return results
    }

    for (const m of mutations) {
      if (abortedRef.aborted) {
        results.push({ id: m.id, status: 'crashed', crash: abortedRef.reason, fails: [], judges: [], ms: 0 })
        continue
      }
      const startedAt = Date.now()
      const applied = applyMutation(copy, m)
      if (!applied.ok) {
        const r = { id: m.id, status: 'unapplied', fails: [], judges: [], ms: Date.now() - startedAt }
        results.push(r)
        logResult(r)
        continue
      }
      const spec = judgeSpec(copy, m)
      let verdict = 'survived'
      let crash
      let fails = []
      const redJudges = new Set()
      const narrowed = (spec?.patterns?.length ?? 0) > 0
      try {
        if (spec?.drift) {
          console.log('  · ' + m.id.padEnd(26) + ' → judgeTests 与测试文件漂移（缺：' + (spec.missing ?? []).join(' / ') + '），回退整文件')
        }
        const files = spec?.files ? (failFast ? orderJudgesFastFirst(spec.files) : spec.files) : [undefined]
        let sawCrash = false
        let sawCaught = false
        for (const f of files) {
          if (abortedRef.aborted) { sawCrash = true; crash = abortedRef.reason; break }
          const subSpec = f === undefined ? { isolation: 'none' } : { ...spec, files: [f], isolation: 'none' }
          let res = await runSuiteAsync(copy, subSpec, hooks)
          if (res.timeout && !abortedRef.aborted) {
            console.log('  · ' + m.id.padEnd(26) + ' → 套件超时，重试一次…')
            res = await runSuiteAsync(copy, subSpec, hooks)
            if (res.timeout) res = { ...res, deterministic: true }
          }
          const fileFails = res.out.split('\n').filter((l) => /^\s*✖/.test(l)).map((l) => l.trim().replace(/\s*\(\d.*$/, ''))
          for (const j of judgesFromFails(res.out)) redJudges.add(j)
          const fileVerdict = classify(res, m)
          if (fileVerdict === 'crashed') {
            sawCrash = true
            crash = crashName(res)
            fails = fails.concat(fileFails)
            break
          }
          if (fileVerdict === 'caught') {
            sawCaught = true
            fails = fails.concat(fileFails)
            if (failFast) break
          }
        }
        verdict = sawCrash ? 'crashed' : sawCaught ? 'caught' : 'survived'
      } finally {
        writeFileSync(path.join(copy, m.file), applied.original)
      }
      const r = verdict === 'crashed'
        ? { id: m.id, status: 'crashed', crash, fails, judges: [...redJudges].sort(), narrowed, ms: Date.now() - startedAt }
        : { id: m.id, status: verdict, fails, judges: [...redJudges].sort(), narrowed, ms: Date.now() - startedAt }
      results.push(r)
      logResult(r)
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
  return results
}

export async function runMutationPool(mutations, {
  workers = 1,
  failFast = true,
  mutationTimeoutMs = MUTATION_TIMEOUT_MS,
  root = ROOT,
} = {}) {
  const hotMutations = []
  const fallbackMutations = []
  for (const m of mutations) {
    // judges 缺失或指向不存在的测试文件时直接保守回落隔离副本全量，避免热 worker 空跑一轮。
    if (isFallbackMutation(m) || judgeSpec(root, m) === undefined) fallbackMutations.push(m)
    else hotMutations.push(m)
  }

  const activePids = new Set()
  const abortedRef = { aborted: false, reason: '' }
  const results = []
  const anomalies = []
  const killAll = () => {
    for (const pid of activePids) {
      killProcessGroup(pid, 'SIGTERM')
      killProcessGroup(pid, 'SIGKILL')
    }
    activePids.clear()
  }

  // 全局宿主低内存看门狗：可用内存跌破底线时整组回收全部子进程保护整机。
  const guardTimer = setInterval(() => {
    const free = hostFreeMB()
    if (free < HOST_FLOOR_MB && !abortedRef.aborted) {
      abortedRef.aborted = true
      abortedRef.reason = '宿主可用内存 ' + free + 'MB < ' + HOST_FLOOR_MB + 'MB——强制回收保护整机'
      killAll()
    }
  }, 3000)
  guardTimer.unref?.()

  const fallbackPromise = runFallbackBatch(fallbackMutations, { root, failFast, activePids, abortedRef })

  const hotQueue = sortHotQueue(hotMutations).map((m) => ({ mutation: m, attempts: 0 }))
  const workerCount = Math.max(0, Math.min(workers, hotQueue.length))
  const hotDone = new Promise((resolve) => {
    if (workerCount === 0) { resolve(); return }
    let liveWorkers = 0
    let pendingTasks = hotQueue.length
    let resolved = false
    let consecutiveStartupFailures = 0
    const checkDone = () => {
      if (!resolved && (pendingTasks === 0 || abortedRef.aborted)) {
        if (abortedRef.aborted) {
          while (hotQueue.length > 0) {
            const left = hotQueue.shift()
            results.push({ id: left.mutation.id, status: 'crashed', crash: abortedRef.reason, fails: [], judges: [], ms: 0 })
            pendingTasks -= 1
          }
        }
        if (liveWorkers === 0) {
          resolved = true
          resolve()
        }
      }
    }

    const spawnWorker = () => {
      if (abortedRef.aborted || hotQueue.length === 0) { checkDone(); return }
      liveWorkers += 1
      let child
      let current = null
      let watchdog = null
      let lastJudge = ''
      let closed = false
      let shuttingDown = false
      let sawReady = false
      let stderrTail = ''

      const clearWatchdog = () => {
        if (watchdog !== null) { clearTimeout(watchdog); watchdog = null }
      }

      const stopChild = () => {
        if (shuttingDown) return
        shuttingDown = true
        clearWatchdog()
        if (child?.pid !== undefined) {
          activePids.delete(child.pid)
          killProcessGroup(child.pid, 'SIGTERM')
          killProcessGroup(child.pid, 'SIGKILL')
        }
      }

      const finishWorker = () => {
        if (closed) return
        closed = true
        clearWatchdog()
        if (child?.pid !== undefined) activePids.delete(child.pid)
        liveWorkers -= 1
        if (!sawReady && !abortedRef.aborted) {
          consecutiveStartupFailures += 1
          if (consecutiveStartupFailures >= 3) {
            abortedRef.aborted = true
            const detail = stderrTail.trim().slice(-400)
            abortedRef.reason = 'worker 连续启动失败 3 次（熔断）' + (detail === '' ? '' : '：' + detail)
            killAll()
          }
        }
        if (!abortedRef.aborted && hotQueue.length > 0 && pendingTasks > 0) {
          spawnWorker()
        }
        checkDone()
      }

      const dispatchNext = () => {
        if (shuttingDown || closed || abortedRef.aborted) { stopChild(); return }
        const item = pickNextTask(hotQueue, lastJudge)
        if (item === undefined) {
          stopChild()
          return
        }
        current = item
        const m = item.mutation
        const spec = judgeSpec(root, m)
        if (spec?.drift) {
          console.log('  · ' + m.id.padEnd(26) + ' → judgeTests 与测试文件漂移（缺：' + (spec.missing ?? []).join(' / ') + '），回退整文件')
        }
        current.startedAt = Date.now()
        current.spec = spec
        watchdog = setTimeout(() => {
          const timedOutItem = current
          current = null
          timedOutItem.attempts += 1
          stopChild()
          if (timedOutItem.attempts < 2 && !abortedRef.aborted) {
            console.log('  · ' + timedOutItem.mutation.id.padEnd(26) + ' → 套件超时，重试一次…')
            hotQueue.unshift(timedOutItem)
          } else {
            const r = {
              id: timedOutItem.mutation.id,
              status: 'crashed',
              crash: '套件超时（确定性：重试仍超时）',
              deterministic: true,
              fails: [],
              judges: [],
              narrowed: (timedOutItem.spec?.patterns?.length ?? 0) > 0,
              ms: Date.now() - timedOutItem.startedAt,
            }
            results.push(r)
            logResult(r)
            pendingTasks -= 1
          }
        }, mutationTimeoutMs)
        try {
          child.send({ type: 'run', mutation: m, spec, failFast })
        } catch {
          clearWatchdog()
          const failed = current
          current = null
          if (failed !== null) {
            hotQueue.unshift(failed)
          }
          stopChild()
        }
      }

      child = fork(WORKER_PROC_PATH, [], {
        cwd: root,
        env: workerEnv(),
        execArgv: [],
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      })
      if (child.pid !== undefined) activePids.add(child.pid)
      child.stdout?.on('data', () => {})
      child.stderr?.on('data', (chunk) => {
        stderrTail = (stderrTail + String(chunk)).slice(-1024)
      })

      child.on('message', (msg) => {
        if (!msg) return
        if (msg.type === 'ready') {
          sawReady = true
          consecutiveStartupFailures = 0
          dispatchNext()
          return
        }
        if (msg.type !== 'result') return
        clearWatchdog()
        const finished = current
        current = null
        if (finished === null) return
        lastJudge = msg.lastJudge || lastJudge

        // 异常结果（survived 或非超时 crashed）交由独立隔离副本复核 1 次，确保零误判。
        if (msg.status === 'survived' || msg.status === 'crashed') {
          anomalies.push(finished.mutation)
          pendingTasks -= 1
        } else {
          const r = {
            id: msg.id,
            status: msg.status,
            crash: msg.crash,
            fails: msg.fails ?? [],
            judges: msg.judges ?? [],
            narrowed: msg.narrowed === true,
            ms: msg.ms,
          }
          results.push(r)
          logResult(r)
          pendingTasks -= 1
        }

        if (msg.shouldRecycle) {
          stopChild()
        } else {
          dispatchNext()
        }
      })

      child.on('error', () => {
        if (current !== null) {
          const item = current
          current = null
          item.attempts += 1
          if (item.attempts < 2 && !abortedRef.aborted) {
            hotQueue.unshift(item)
          } else {
            const r = { id: item.mutation.id, status: 'crashed', crash: 'worker 进程启动/通信失败', fails: [], judges: [], ms: 0 }
            results.push(r)
            logResult(r)
            pendingTasks -= 1
          }
        }
        stopChild()
        finishWorker()
      })

      child.on('exit', () => {
        if (current !== null) {
          const item = current
          current = null
          if (abortedRef.aborted) {
            results.push({ id: item.mutation.id, status: 'crashed', crash: abortedRef.reason, fails: [], judges: [], ms: 0 })
            pendingTasks -= 1
          } else {
            item.attempts += 1
            if (item.attempts < 2) {
              hotQueue.unshift(item)
            } else {
              const r = { id: item.mutation.id, status: 'crashed', crash: 'worker 意外退出', fails: [], judges: [], ms: 0 }
              results.push(r)
              logResult(r)
              pendingTasks -= 1
            }
          }
        }
        finishWorker()
      })
    }

    for (let i = 0; i < workerCount; i += 1) spawnWorker()
  })

  try {
    await hotDone
    const fallbackResults = await fallbackPromise
    results.push(...fallbackResults)
    if (anomalies.length > 0 && !abortedRef.aborted) {
      const verified = await runFallbackBatch(anomalies, { root, failFast, activePids, abortedRef })
      results.push(...verified)
    } else if (anomalies.length > 0) {
      for (const m of anomalies) {
        results.push({ id: m.id, status: 'crashed', crash: abortedRef.reason, fails: [], judges: [], ms: 0 })
      }
    }
  } finally {
    clearInterval(guardTimer)
    killAll()
  }

  return results
}
