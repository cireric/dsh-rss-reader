/**
 * 增量模式（opt-in）：`--changed` 只跑受影响的变异，`--incremental` 复用 caught 缓存。
 * gate 默认路径**完全不知道缓存存在**（判据是「这一轮真的把每条都改坏了一次」）。
 *
 * 缓存 key 的脚本版本 = **入口 + scripts/mutation/ 下全部模块**的内容哈希：拆模块之后，
 * 只哈希入口会让「改了判定逻辑但缓存还认旧结论」变成伪绿。目录枚举保证新增模块自动纳入。
 *
 * 为什么默认关：gate 的判据是「这一轮真的把每条都改坏了一次」。缓存只服务开发内环
 *（改一个文件后只重跑受影响的那几条），全量 gate 永远走完整路径（不传 --changed/--incremental）。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ROOT } from './host.mjs'

const CACHE_PATH = path.join(ROOT, '.mutation-cache.json')
const RUNNER_DIR = fileURLToPath(new URL('./', import.meta.url))
const ENTRY_FILE = fileURLToPath(new URL('../mutation-test.mjs', import.meta.url))
/** 入口 + 本目录全部模块（排序，新增模块自动纳入）。 */
export const RUNNER_FILES = [ENTRY_FILE, ...readdirSync(RUNNER_DIR)
  .filter((name) => name.endsWith('.mjs'))
  .map((name) => path.join(RUNNER_DIR, name))].sort()

// 脚本自身进 key：判定逻辑或条目改过，旧缓存必须整体失效。
export function scriptVersion() {
  const hash = createHash('sha256')
  for (const file of RUNNER_FILES) hash.update(readFileSync(file))
  return hash.digest('hex').slice(0, 16)
}

// src/x.ts → lib/x.js；src/client/** 整体产物是单文件 lib/client.js。
export function libOfSource(file) {
  if (file.startsWith('src/client/')) return 'lib/client.js'
  const matched = /^src\/(.+)\.tsx?$/.exec(file)
  return matched === null ? undefined : 'lib/' + matched[1] + '.js'
}

const IMPORT_SPEC_RE = /(?:import|export)\s+(?:type\s+)?(?:[^'";]+?\s+from\s+)?['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g

function walkFiles(dir, predicate, acc = []) {
  if (!existsSync(dir)) return acc
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, predicate, acc)
    else if (predicate(full)) acc.push(full)
  }
  return acc
}

function toPosix(rel) {
  return rel.split(path.sep).join('/')
}

function resolveRelativeSource(root, fromRel, specifier) {
  const fromDir = path.posix.dirname(fromRel)
  const rawTarget = path.posix.normalize(path.posix.join(fromDir, specifier))
  const candidates = []
  if (rawTarget.endsWith('.js') || rawTarget.endsWith('.jsx')) {
    const stem = rawTarget.replace(/\.jsx?$/, '')
    candidates.push(stem + '.ts', stem + '.tsx', rawTarget)
  } else if (rawTarget.endsWith('.ts') || rawTarget.endsWith('.tsx') || rawTarget.endsWith('.mjs')) {
    candidates.push(rawTarget)
  } else {
    candidates.push(rawTarget + '.ts', rawTarget + '.tsx', rawTarget + '.mjs', rawTarget + '/index.ts', rawTarget + '/index.tsx')
  }
  for (const candidate of candidates) {
    if (existsSync(path.join(root, candidate))) return candidate
  }
  return undefined
}

function collectReverseDeps(root, files) {
  const reverse = new Map()
  for (const rel of files) {
    const text = readFileSync(path.join(root, rel), 'utf8')
    IMPORT_SPEC_RE.lastIndex = 0
    let match
    while ((match = IMPORT_SPEC_RE.exec(text)) !== null) {
      const spec = match[1] ?? match[2]
      if (!spec) continue
      const target = resolveRelativeSource(root, rel, spec)
      if (target === undefined) continue
      let list = reverse.get(target)
      if (list === undefined) {
        list = new Set()
        reverse.set(target, list)
      }
      list.add(rel)
    }
  }
  return reverse
}

function expandReverse(seeds, reverseDeps) {
  const visited = new Set(seeds)
  const queue = [...seeds]
  while (queue.length > 0) {
    const current = queue.shift()
    const parents = reverseDeps.get(current)
    if (parents === undefined) continue
    for (const parent of parents) {
      if (visited.has(parent)) continue
      visited.add(parent)
      queue.push(parent)
    }
  }
  return visited
}

/** 从 src/** 构造反向导入图：改动共享根模块时，必须沿引用链追到所有消费者与 lib/client.js。 */
export function buildSourceReverseGraph(root = ROOT) {
  const files = walkFiles(path.join(root, 'src'), (file) => /\.(ts|tsx)$/.test(file))
    .map((file) => toPosix(path.relative(root, file)))
  return collectReverseDeps(root, files)
}

function buildTestReverseGraph(root = ROOT) {
  const files = walkFiles(path.join(root, 'tests'), (file) => file.endsWith('.mjs'))
    .map((file) => toPosix(path.relative(root, file)))
  return collectReverseDeps(root, files)
}

// git 里的改动 → 受影响的变异。
//   · src/** 沿静态反向导入图传递展开，任何受影响的 src/client/** 都会连带命中 lib/client.js；
//   · tests/*.test.mjs 直接命中引用它的 judges，tests/ 下非 test 辅助文件沿反向导入展开到引用它的 *.test.mjs；
//   · 构建与运行器配置按影响面落到 lib/client.js 或全量。其余（文档/AGENTS 等）不影响判据。
export function affectedPredicate(files, root = ROOT) {
  const libFiles = new Set()
  const testFiles = new Set()
  const srcSeeds = []
  const helperSeeds = []
  let all = false
  for (const rawFile of files) {
    const file = toPosix(rawFile)
    if (file.startsWith('lib/')) libFiles.add(file)
    else if (file.startsWith('tests/')) {
      if (file.endsWith('.test.mjs')) testFiles.add(path.posix.basename(file))
      else if (file.endsWith('.mjs')) helperSeeds.push(file)
    } else if (file.startsWith('src/')) {
      const lib = libOfSource(file)
      if (lib === undefined) all = true
      else srcSeeds.push(file)
    } else if (file === 'tsdown.config.ts' || file === 'tsconfig.client.json') {
      libFiles.add('lib/client.js')
    } else if (
      file === 'tsconfig.json'
      || file === 'package.json'
      || file === 'scripts/mutation-test.mjs'
      || file.startsWith('scripts/mutation/')
      || file === 'scripts/build.sh'
    ) {
      all = true
    }
  }
  if (!all && srcSeeds.length > 0) {
    const reverseSrc = buildSourceReverseGraph(root)
    const impacted = expandReverse(srcSeeds, reverseSrc)
    for (const rel of impacted) {
      const lib = libOfSource(rel)
      if (lib !== undefined) libFiles.add(lib)
    }
  }
  if (!all && helperSeeds.length > 0) {
    const reverseTests = buildTestReverseGraph(root)
    const impacted = expandReverse(helperSeeds, reverseTests)
    let foundTest = false
    for (const rel of impacted) {
      if (rel.startsWith('tests/') && rel.endsWith('.test.mjs')) {
        testFiles.add(path.posix.basename(rel))
        foundTest = true
      }
    }
    // 找不到任何 *.test.mjs 引用时保守不漏报（可能是动态 import）。
    if (!foundTest) all = true
  }
  return (m) => all || libFiles.has(m.file) || (m.judges ?? []).some((judge) => testFiles.has(judge))
}

export function gitChangedFiles() {
  try {
    const tracked = execSync('git diff --name-only HEAD', { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const untracked = execSync('git ls-files --others --exclude-standard', { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const lines = (tracked + String.fromCharCode(10) + untracked).split(String.fromCharCode(10))
    return [...new Set(lines.map((line) => line.trim()).filter(Boolean))]
  } catch (error) {
    console.error('--changed 需要可用的 git：' + error.message)
    return undefined
  }
}

function sha256OfFile(file) {
  return existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : 'missing'
}

// key 至少含：变异 id / from / to / 目标文件内容 / judge 文件内容 / Node 主版本 / 脚本版本。
export function mutationCacheKey(m, version) {
  const parts = [m.id, m.file, m.from, m.to, process.versions.node.split('.')[0], version, sha256OfFile(path.join(ROOT, m.file))]
  for (const judge of [...new Set(m.judges ?? [])].sort()) parts.push(judge + ':' + sha256OfFile(path.join(ROOT, 'tests', judge)))
  return createHash('sha256').update(parts.join(String.fromCharCode(0))).digest('hex')
}

export function loadCache() {
  try {
    const raw = JSON.parse(readFileSync(CACHE_PATH, 'utf8'))
    return raw !== null && typeof raw === 'object' && typeof raw.entries === 'object' ? raw : { entries: {} }
  } catch {
    // 缓存损坏/不存在都退回空缓存：它是加速件，不是判据（entries 为空 ⇒ 全部重跑）
    return { entries: {} }
  }
}

export function saveCache(cache) {
  // 只缓存 caught：survived / crashed / unapplied 永远重跑（它们本来就该让 gate 红）。
  writeFileSync(CACHE_PATH, JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), entries: cache.entries }, null, 2) + String.fromCharCode(10))
}
