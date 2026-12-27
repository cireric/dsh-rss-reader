/**
 * config.json 的**唯一生产写口**：`updateConfigFile`（2026-11-30，架构改进候选 1）。
 *
 * 这一层钉的是写纪律，不是某个调用方：
 *  - 读 → 改 → 原子写；改的是整份文件，但只由 `change` 碰它要碰的键；
 *  - 连续两个写者改不同键，先写的那个必须活下来（这正是不缓存整份 config 的理由）；
 *  - `change` 抛错或返回非法形状时，原文件逐字节不变、不留临时文件；
 *  - 文件不存在时以「空订阅」为基线，首次安装可以创建；
 *  - 守门：`src/**` 只有 storage/config-file.ts 能 import 低层 `writeConfigFile`。
 *
 * 判据都从模块的公开边界观察（readConfigFile / writeConfigFile / updateConfigFile），不碰内部字段。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readConfigFile, updateConfigFile, writeConfigFile } from '../lib/storage/config-file.js'

const FEED = { url: 'https://a.example/feed.xml', title: 'A' }
const SRC = fileURLToPath(new URL('../src', import.meta.url))

function tempConfig() {
  const dir = mkdtempSync(join(tmpdir(), 'rss-config-update-'))
  return { dir, path: join(dir, 'config.json') }
}

/** 一份「所有顶层键都在」的夹具：任何一次写回若丢掉别的键，下面的断言会立刻翻红。 */
function fullConfig() {
  return {
    version: 1,
    feeds: { f1: FEED },
    folders: ['技术'],
    feedOrder: ['f1'],
    rsshub: { instances: ['https://hub.example'], hiddenNamespaces: [], hideNsfw: true },
    viewPreferences: { layout: 'list' },
    curatedSources: [],
  }
}

test('updateConfigFile：改一个键时，其它顶层键逐字段保留', () => {
  const { dir, path } = tempConfig()
  try {
    writeConfigFile(path, fullConfig())
    const before = readConfigFile(path)
    const after = updateConfigFile(path, (current) => ({
      ...current,
      curatedSources: [{ url: 'https://b.example/', addedAt: '2026-11-01T00:00:00.000Z' }],
    }))
    assert.deepEqual(after.feeds, before.feeds)
    assert.deepEqual(after.folders, before.folders)
    assert.deepEqual(after.feedOrder, before.feedOrder)
    assert.deepEqual(after.rsshub, before.rsshub)
    assert.deepEqual(after.viewPreferences, before.viewPreferences)
    assert.equal(after.curatedSources.length, 1, '被改的那个键必须换掉')
    assert.deepEqual(readConfigFile(path), after, '落盘的就是返回的那份')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('updateConfigFile：连续两次改不同键，两个都活（没有整份覆盖）', () => {
  const { dir, path } = tempConfig()
  try {
    writeConfigFile(path, { version: 1, feeds: { f1: FEED } })
    updateConfigFile(path, (current) => ({
      ...current,
      rsshub: { instances: ['https://hub.example'], hiddenNamespaces: [], hideNsfw: false },
    }))
    updateConfigFile(path, (current) => ({
      ...current,
      curatedSources: [{ url: 'https://b.example/', addedAt: '2026-11-01T00:00:00.000Z' }],
    }))
    const file = readConfigFile(path)
    assert.deepEqual(file.feeds, { f1: FEED }, '第一次写之前就存在的订阅必须还在')
    assert.deepEqual(file.rsshub?.instances, ['https://hub.example'], '第一次写的 rsshub 必须还在')
    assert.equal(file.curatedSources?.length, 1, '第二次写的清单必须落盘')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('updateConfigFile：change 抛错或返回非法形状时，原文件逐字节不变且不留临时文件', () => {
  const { dir, path } = tempConfig()
  try {
    writeConfigFile(path, fullConfig())
    const before = readFileSync(path)
    assert.throws(() => updateConfigFile(path, () => { throw new Error('boom') }), /boom/)
    assert.deepEqual(readFileSync(path), before, 'change 抛错不许碰原文件')
    assert.throws(
      () => updateConfigFile(path, (current) => ({ ...current, version: 2 })),
      /版本/,
      '写前校验必须挡住非法形状',
    )
    assert.deepEqual(readFileSync(path), before, '写前校验失败不许碰原文件')
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], '临时文件必须清掉')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('updateConfigFile：文件不存在时以空订阅为基线（首次安装可创建）', () => {
  const { dir, path } = tempConfig()
  try {
    const created = updateConfigFile(path, (current) => {
      assert.deepEqual(current, { version: 1, feeds: {} }, '缺文件 = 空订阅，不是一次读失败')
      return { ...current, feeds: { f1: FEED } }
    })
    assert.equal(created.version, 1)
    assert.deepEqual(readConfigFile(path).feeds, { f1: FEED })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** 递归列出 src 下的 .ts / .tsx（测试要守的是「生产代码里谁可以 import 低层写口」）。 */
function sourceFiles(dir) {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...sourceFiles(full))
    else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) files.push(full)
  }
  return files
}

// 只认 import 语句：memory-store 里有一个同名的**内存**局部函数，它不是低层文件写口。
const IMPORTS_WRITE = /import\s+(?:type\s+)?\{[^}]*\bwriteConfigFile\b[^}]*\}\s*from\s*['"][^'"]*config-file\.js['"]/

test('守门：src/** 只有 storage/config-file.ts 能 import writeConfigFile（生产写口唯一）', () => {
  const offenders = sourceFiles(SRC)
    .filter((file) => !file.endsWith(join('storage', 'config-file.ts')))
    .filter((file) => IMPORTS_WRITE.test(readFileSync(file, 'utf8')))
    .map((file) => relative(SRC, file))
  assert.deepEqual(offenders, [], '生产代码只能经 updateConfigFile 写 config.json：' + offenders.join(', '))
})

test('原型链防护：config.json 含 __proto__ 源 ID 时拒绝装载且不污染原型', () => {
  const { dir, path } = tempConfig()
  try {
    // JSON.stringify 不会序列化普通对象的 __proto__；直接手写原始文本模拟恶意文件
    writeFileSync(path, '{"version":1,"feeds":{"__proto__":{"url":"https://evil.example/feed.xml","title":"Evil"}}}')
    assert.throws(() => readConfigFile(path), /源 ID 不合法：__proto__/)
    assert.equal(({}).url, undefined, 'Object.prototype 不得被污染')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
