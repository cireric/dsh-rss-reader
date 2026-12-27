import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { MUTATIONS } from '../scripts/mutation/table.mjs'
import { judgeSpec, killProcessGroup } from '../scripts/mutation/suite.mjs'
import { runMutationPool } from '../scripts/mutation/worker.mjs'
import { affectedPredicate } from '../scripts/mutation/incremental.mjs'

/**
 * 结构判据：入口 + scripts/mutation/ 下全部模块。
 *
 * 2026-11-18 拆分后这里不再读单文件——但**断言的内容不变**：它们守的是「别把资源闸 /
 * 超时 / 漂移兜底 / worker 预算删掉」，这些失效形态都**不会让任何行为用例变红**，
 * 只有结构判据挡得住（docs/pitfalls.md §1.10 / §2.13）。拆文件只改读取面，不改判据。
 */
const ENTRY = 'scripts/mutation-test.mjs'
const DIR = 'scripts/mutation'
const MODULES = readdirSync(DIR).filter((name) => name.endsWith('.mjs')).sort().map((name) => DIR + '/' + name)
const sources = [ENTRY, ...MODULES].map((file) => ({ file, text: readFileSync(file, 'utf8') }))
const src = sources.map((s) => s.text).join('\n\n')
const sourceOf = (file) => {
  const found = sources.find((s) => s.file === file)
  assert.ok(found, '缺模块: ' + file)
  return found.text
}

test('runner 已函数化且走常驻 fork 进程池与内存注入', () => {
  for (const anchor of ["import { fork } from 'node:child_process'", 'registerHooks(', 'function parseArgs(', 'function runSuite(', 'function applyMutation(', 'function classify(', 'function classifyError(', 'function collectResults(', 'function partitionMutations(', 'function runMutationPool(']) assert.ok(src.includes(anchor), '缺锚点: ' + anchor)
})
test('拆分后入口只留 CLI/装配：表与运行器都不许回流', () => {
  const entry = sourceOf(ENTRY)
  assert.ok(entry.includes('async function main()'), '入口必须仍是 CLI 入口')
  assert.ok(!entry.includes('function runSuite('), 'runSuite 不许回流入口（应在 suite.mjs）')
  assert.ok(!entry.includes('id: \'link-协议白名单失效\''), '1,956 行数据表不许回流入口（应在 table.mjs）')
  assert.ok(sourceOf('scripts/mutation/table.mjs').includes('export const MUTATIONS'), 'table.mjs 必须导出 MUTATIONS')
})
test('缓存版本必须枚举模块目录，不许只哈希入口', () => {
  const incremental = sourceOf('scripts/mutation/incremental.mjs')
  assert.ok(incremental.includes('RUNNER_FILES'), '缺 RUNNER_FILES（脚本版本的文件清单）')
  assert.ok(incremental.includes('readdirSync'), '缺目录枚举：新增模块必须自动进版本哈希')
  assert.ok(incremental.includes("file.startsWith('scripts/mutation/')"), '--changed 必须把整个模块目录算作「全部」')
})
test('隔离副本只拷必要目录、不拷 node_modules/.git/.worktrees', () => {
  assert.ok(src.includes("mkdtempSync(") && src.includes(".worktrees"))
})
test('gate 轮可回收 judges 快照（--dump-judges + mutation:calibrate 入口）', () => {
  assert.ok(src.includes('function writeJudgesDump('), '缺 writeJudgesDump')
  const pkg = readFileSync('package.json', 'utf8')
  assert.ok(pkg.includes('"mutation:calibrate"'), 'package.json 缺 mutation:calibrate')
})
test('fast 模式与退出码契约（fast 恒非 0；judges 漂移不静默）', () => {
  assert.ok(src.includes('function exitCodeFor('), '缺 exitCodeFor')
  assert.ok(src.includes('只跑 judges 并集'), '缺 fast 内环')
  assert.ok(src.includes('judges 缺失或指向不存在的测试文件'), '缺漂移兜底')
  assert.ok(src.includes('? 3 : 4') && src.includes('? 0 : 1'), '退出码契约形状不对')
})
test('副本忠实化：mtime 镜像 + 副本基线红必须使判定无效', () => {
  assert.ok(src.includes('preserveTimestamps: true'), '缺 preserveTimestamps（mtime 反超会让 client-bundle:265 对任何变异必红）')
  assert.ok(src.includes('副本基线红'), '缺 worker 副本基线卫兵')
  assert.ok(src.includes('副本基线红，重试一次'), '缺副本基线重试（并行负载偶发超时不能直接判 136 条幸存）')
})
test('套件挂死不许挂死门槛：execSync 时限 + 外部 watchdog + 逐条流式打印', () => {
  assert.ok(src.includes('SUITE_TIMEOUT_MS'), '缺套件时限（终审 C1 实测挂死 40+ 分钟）')
  assert.ok(src.includes('MUTATION_TIMEOUT_MS'), '缺单条变异外部 watchdog 时限')
  assert.ok(src.includes('套件超时'), '缺超时判名')
  assert.ok(src.includes('WORKER_MAX_ESM_MUTATIONS'), '缺常驻 worker ESM 回收阈值')
  assert.ok(src.includes("'  · '"), '缺逐条回传即打印的可观测性')
})
test('宿主资源闸：并发/堆/内存水位都必须在脚本里（2026-10-18 整机死机轮）', () => {
  // 为什么钉这三处：它们不改变任何判定语义，改坏之后**套件照样全绿**，但门槛会重新变成
  // 「约 60 个 node 进程 × 每个 4 GB 堆上限」——那正是把整机拖进 compressor 死亡螺旋的形态。
  assert.ok(src.includes('--test-concurrency='), '缺套件内并发封顶（默认 10 会与 worker 数相乘）')
  assert.ok(src.includes("' --max-old-space-size=' + SUITE_HEAP_MB"), '缺子进程堆上限（NODE_OPTIONS 会被 execSync→node→node --test 三层继承）')
  // ⚠️ 必须钉**字面量**而不是前缀：本轮实测踩过 —— 模板字符串把 \d 吃成 d，正则变成
  // /--max-old-space-size=d+/ ⇒ 永远匹配不到东西、摘除静默失效。而「前缀存在」式断言在
  // 那个坏形态下照样绿（自审实测）⇒ 等于没钉住。
  assert.ok(src.includes('replace(/--max-old-space-size=\\d+/g'), '摘除正则必须逐字是 \\d+：转义写错一个字符就静默失效')
  assert.ok(src.includes('HOST_FLOOR_MB'), '缺宿主低内存看门狗')
  assert.ok(src.includes("function defaultWorkers()"), 'worker 数必须由宿主资源算出')
  assert.ok(!src.includes('os.cpus().length - 2'), 'worker 数不许退回固定 cpus-2（本机会给到 6）')
  // 显式 --workers 是绕过 defaultWorkers 的唯一入口，必须同样被夹（自审轮实测：旧实现里
  // `--workers 8` 畅通无阻，资源闸形同虚设）。
  assert.ok(src.includes('const ceiling = defaultWorkers()'), '--workers 必须受同一资源闸夹取')
})
test('P1：judgeTests 细化必须带「跑前漂移校验」，不许靠 pattern 静默跳过', () => {
  // 为什么钉这两处：node --test 在 pattern 一条都没匹配上时**照样报 pass**（实测：
  // `ℹ tests 1 / pass 1`，文件自身被算成一条通过的测试）⇒ 只靠输出识别不出 0 命中，
  // 失效形态就是「变异看起来幸存」。判据必须在跑之前查名字还在不在。
  assert.ok(src.includes('judgeSpec('), '缺 judgeSpec（judges + judgeTests 的唯一入口）')
  assert.ok(src.includes('judgeTests'), '缺 judgeTests')
  assert.ok(src.includes('--test-name-pattern='), '缺测试名过滤')
  assert.ok(src.includes("src.includes(\"test('\" + name"), '缺跑前存在性校验（漂移兜底）')
  assert.ok(src.includes('drift'), '缺漂移回退标记')
  assert.ok(src.includes('回退整文件'), '漂移时必须回退整文件，不许静默跳过')
})

test('P2：增量模式 opt-in，gate 默认路径不读缓存，且只缓存 caught', () => {
  // 三条判据：① 默认（不传 --changed/--incremental）完全不知道缓存存在；
  // ② 缓存只收 caught（survived/crashed/unapplied 永远重跑）；③ 缓存文件不进 VCS。
  assert.ok(src.includes("a === '--changed'"), '缺 --changed')
  assert.ok(src.includes("a === '--incremental'"), '缺 --incremental')
  assert.ok(src.includes('const useCache = args.changed || args.incremental'), 'gate 默认路径不许读缓存')
  assert.ok(src.includes("if (r.status !== 'caught') continue"), '缓存只许收 caught')
  assert.ok(readFileSync('.gitignore', 'utf8').includes('.mutation-cache.json'), '.mutation-cache.json 必须进 .gitignore')
})
test('P0：judge 套件不得退回固定 sleep（等待必须是 waitFor/settle）', () => {
  // 为什么钉这个：固定 sleep 是**同步点**，不是保险丝（docs/pitfalls.md §2.13）。
  // 它一旦被复制回来，scroll-dom 会从 3s 退回 15s，而且不会有任何断言变红 ——
  // 只有结构判据挡得住。
  const scroll = readFileSync('tests/scroll-dom.test.mjs', 'utf8')
  assert.ok(!scroll.includes('await sleep('), 'scroll-dom 出现了裸 sleep：等待请用 waitFor(业务条件) / settle()')
  assert.ok(scroll.includes('dom-harness.mjs'), 'scroll-dom 必须通过 dom-harness.mjs 挂载')
  const harness = readFileSync('tests/helpers/dom-harness.mjs', 'utf8')
  assert.ok(harness.includes('const settle = async'), 'dom-harness 缺 settle()')
  assert.ok(harness.includes('export async function waitFor('), 'dom-harness 缺 waitFor()')
  for (const file of ['tests/client-bundle.test.mjs', 'tests/unread-accounting.test.mjs']) {
    assert.ok(readFileSync(file, 'utf8').includes('UNDO_WINDOW_MS'), file + ' 缺撤销窗口捕获（5000ms 定时器必须只捕获不排程）')
  }
})

test('P0(二次)：通知的 10s 定时器必须只捕获不排程，且预算闸覆盖全部 7 个现场', () => {
  // 为什么钉这个：NOTICE_DURATION_DEFAULT_MS=10s 的自动消失窗口由 store 的 deps.setTimeout 排程，
  // 测试结束没人清 ⇒ 每个 judge 进程白等 10 秒（实测 94/465 条变异命中，串行 978s）。
  // 修法是「捕获不排程 + 断言窗口时长」，所以这两件事都必须有判据看着，否则下次又会长回来。
  const domFixtures = new Set(['scroll-dom', 'settings-page-dom'])
  const fixtures = ['scroll-dom', 'nav-selection', 'client-bundle', 'settings-page-dom', 'source-pack-client', 'explore-hide-failure', 'feed-order-client']
  const helper = readFileSync('tests/helpers/timer-capture.mjs', 'utf8')
  assert.ok(helper.includes('NOTICE_DURATION_DEFAULT_MS'), '捕获器必须以通知默认时长为阈值（不是硬编码 5000）')
  const harness = readFileSync('tests/helpers/dom-harness.mjs', 'utf8')
  assert.ok(harness.includes('captureLongTimers'), 'dom-harness 必须接入长定时器捕获器')
  const perf = readFileSync('tests/perf/mutation-judge-budget.test.mjs', 'utf8')
  for (const name of fixtures) {
    const src = readFileSync('tests/' + name + '.test.mjs', 'utf8')
    if (domFixtures.has(name)) {
      assert.ok(src.includes('dom-harness.mjs'), name + ' 必须通过 dom-harness.mjs 继承长定时器捕获')
    } else {
      assert.ok(src.includes('captureLongTimers'), name + ' 夹具没接长定时器捕获器（judge 会白等 10 秒）')
    }
    assert.ok(perf.includes(name + '.test.mjs'), name + ' 不在墙钟预算表里（回归时没人喊）')
  }
})
test('P3：--timings 报表可算出 >=1s 占比与 ETA（观察优化空间的唯一入口）', () => {
  assert.ok(src.includes("a === '--timings'"), '缺 --timings')
  assert.ok(src.includes('function writeTimings('), '缺 writeTimings')
  assert.ok(src.includes('slowShare'), '缺 >=1s 占比（优化空间就看这个数）')
  assert.ok(src.includes('etaSecondsByWorkers'), '缺 ETA')
})
test('内环无墙钟断言（timing 判据全部住在 tests/perf/）', () => {
  assert.ok(!readFileSync('tests/overview-scale.test.mjs', 'utf8').includes('OVERVIEW_BUDGET_MS'), '内环仍有墙钟判据（终审 I1：负载刀口）')
  assert.ok(readFileSync('tests/perf/overview-scale.test.mjs', 'utf8').includes('OVERVIEW_BUDGET_MS'), 'perf 侧未收编 timing 判据')
})

test('变异锚点：每条 from 在目标文件里恰好命中一次', () => {
  // 为什么要有这条（两次实证）：2026-11-19 R4 把正文态收成 bodyState、2026-11-20 R2-01 让
  // activate 先调 rememberSelection()，各打断一条变异锚点。全量 gate 报「未应用」并把它计成
  // 幸存 —— 条目还在表里，门槛实际已经没守住，而只有跑到全量 gate 才看得见。
  // 这条判据只看「能不能应用」，不看「应用后会不会被抓住」（后者只有 gate 能回答）。
  const texts = new Map()
  const textOf = (file) => {
    if (!texts.has(file)) {
      assert.ok(existsSync(file), '变异目标文件不存在: ' + file)
      texts.set(file, readFileSync(file, 'utf8'))
    }
    return texts.get(file)
  }
  const problems = []
  for (const mutation of MUTATIONS) {
    const count = textOf(mutation.file).split(mutation.from).length - 1
    if (count !== 1) problems.push(mutation.id + ' → 命中 ' + count + ' 次（' + mutation.file + '）')
  }
  assert.deepEqual(problems, [], '变异锚点失效（重构/改名后要重锚）:\n' + problems.join('\n'))
})

test('恢复后基线未恢复干净必须非零退出，不许打印全部被抓到', () => {
  const entry = sourceOf(ENTRY)
  const contaminated = entry.indexOf('if (!after.ok)')
  const allCaught = entry.indexOf("console.log('全部被抓到。')")
  assert.ok(contaminated >= 0, '缺少 !after.ok 的显式失败分支')
  assert.ok(allCaught > contaminated, '!after.ok 分支必须置于「全部被抓到。」之前')
  const guard = entry.slice(contaminated, allCaught)
  assert.ok(guard.includes('process.exitCode = 1') && guard.includes('return'), '!after.ok 必须置 exitCode = 1 并立即返回')
})

test('judgeTests 零漂移：每条变异声明的测试名都能在 judge 或 helper 里找到', () => {
  const drifted = []
  for (const mutation of MUTATIONS) {
    const spec = judgeSpec(process.cwd(), mutation)
    assert.ok(spec !== undefined, mutation.id + ' 缺少有效的 judges')
    if (spec.drift) drifted.push(mutation.id + ' → ' + spec.missing.join('、'))
  }
  assert.deepEqual(drifted, [], 'judgeTests 漂移：\n' + drifted.join('\n'))
})

test('worker 进程组清理：killProcessGroup 连同孙进程一并回收，且 worker 终止路径先杀进程组', async () => {
  const workerSrc = sourceOf('scripts/mutation/worker.mjs')
  assert.ok(workerSrc.includes("killProcessGroup(child.pid, 'SIGTERM')"), 'worker 停止路径必须先杀进程组')
  assert.ok(workerSrc.includes("killProcessGroup(child.pid, 'SIGKILL')"), 'worker 停止路径必须升级 SIGKILL 回收进程组')
  assert.ok(workerSrc.includes('activePids.add(child.pid)') && workerSrc.includes('activePids.delete(child.pid)'), 'worker 必须登记并注销活跃子进程 pid')

  // 非 Windows 下用 detached 子进程再拉起常驻孙进程，验证整组回收不会残留孤儿进程。
  if (process.platform === 'win32') return
  const child = spawn(process.execPath, [
    '-e',
    "const { spawn } = require('node:child_process'); const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' }); process.stdout.write(String(g.pid) + '\\n'); setInterval(() => {}, 10000);",
  ], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const grandchildPid = await new Promise((resolve, reject) => {
    let buf = ''
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const line = buf.split('\n')[0].trim()
      if (/^\d+$/.test(line)) resolve(Number(line))
    })
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error('测试父进程提前退出：' + code)))
  })
  const exited = new Promise((resolve) => child.once('exit', resolve))
  killProcessGroup(child.pid, 'SIGKILL')
  await exited

  // 等操作系统回收孙进程，确认 kill(pid, 0) 抛 ESRCH。
  let alive = true
  for (let i = 0; i < 40; i += 1) {
    try {
      process.kill(grandchildPid, 0)
      await new Promise((resolve) => setTimeout(resolve, 25))
    } catch (error) {
      if (error && error.code === 'ESRCH') { alive = false; break }
      throw error
    }
  }
  assert.equal(alive, false, 'killProcessGroup 后孙进程 ' + grandchildPid + ' 仍存活')
})

test('affectedPredicate：共享根模块沿反向导入图传递命中 lib/client.js，helper 展开到消费测试', () => {
  const dividerPred = affectedPredicate(['src/today-divider.ts'])
  assert.equal(dividerPred({ file: 'lib/today-divider.js', judges: [] }), true)
  assert.equal(dividerPred({ file: 'lib/client.js', judges: [] }), true)
  assert.equal(dividerPred({ file: 'lib/refresh.js', judges: [] }), false)

  const cursorPred = affectedPredicate(['src/cursor.ts'])
  assert.equal(cursorPred({ file: 'lib/cursor.js', judges: [] }), true)
  assert.equal(cursorPred({ file: 'lib/item-page.js', judges: [] }), true)
  assert.equal(cursorPred({ file: 'lib/store-sqlite.js', judges: [] }), true)
  assert.equal(cursorPred({ file: 'lib/client.js', judges: [] }), true)

  const helperPred = affectedPredicate(['tests/helpers/dom-harness.mjs'])
  assert.equal(helperPred({ file: 'lib/client.js', judges: ['scroll-dom.test.mjs'] }), true)
  assert.equal(helperPred({ file: 'lib/refresh.js', judges: ['refresh.test.mjs'] }), false)

  const docPred = affectedPredicate(['docs/PLAN.md'])
  assert.equal(docPred({ file: 'lib/client.js', judges: ['scroll-dom.test.mjs'] }), false)
  assert.equal(docPred({ file: 'lib/refresh.js', judges: ['refresh.test.mjs'] }), false)
})

test('runMutationPool 三类探针：幸存 / ReferenceError 崩溃 / 死循环超时后仍能捕获后续正常变异', async () => {
  // 1. 幸存探针：只改注释，断言全绿 → 必须报告 survived（绝不假绿）
  const surviveProbe = {
    id: 'probe-survived',
    file: 'lib/cursor.js',
    judges: ['cursor-fence.test.mjs'],
    from: 'export function encodeCursor(',
    to: '/* probe-noop */ export function encodeCursor(',
  }
  // 2. ReferenceError 崩溃探针：必须判 crashed，绝不误判 caught
  const crashProbe = {
    id: 'probe-crash',
    file: 'lib/cursor.js',
    judges: ['cursor-fence.test.mjs'],
    from: 'export function encodeCursor(',
    to: 'void __NON_EXISTENT_MUT_PROBE__; export function encodeCursor(',
  }
  // 3. 同步死循环超时探针：必须被外部 watchdog 击杀并记「套件超时」，且不阻塞后续正常变异
  const hangProbe = {
    id: 'probe-hang',
    file: 'lib/cursor.js',
    judges: ['cursor-fence.test.mjs'],
    from: 'export function encodeCursor(',
    to: 'while (true) {} export function encodeCursor(',
  }
  // 4. 正常可捕获变异：必须被抓住
  const realMut = MUTATIONS.find((m) => m.id === 'link-协议白名单失效')
  assert.ok(realMut, '缺基准变异 link-协议白名单失效')

  const res = await runMutationPool([surviveProbe, crashProbe, hangProbe, realMut], {
    workers: 2,
    failFast: true,
    mutationTimeoutMs: 1200,
  })
  const byId = new Map(res.map((r) => [r.id, r]))
  assert.equal(byId.get('probe-survived')?.status, 'survived', '无害变异必须报告 survived')
  assert.equal(byId.get('probe-crash')?.status, 'crashed', 'ReferenceError 崩溃必须报告 crashed')
  assert.equal(byId.get('probe-hang')?.status, 'crashed', '死循环必须被 watchdog 击杀并报告 crashed')
  assert.match(String(byId.get('probe-hang')?.crash ?? ''), /超时/, '死循环崩溃原因必须标明超时')
  assert.equal(byId.get(realMut.id)?.status, 'caught', '超时/崩溃后的池必须继续正确捕获正常变异')
})
