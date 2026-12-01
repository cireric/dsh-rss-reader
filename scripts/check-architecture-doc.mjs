/**
 * docs/architecture.md 的可执行契约：链接、符号锚点、端点计数、模块归属、引用一致性、行数。
 *
 * 为什么要有它：本文的结论全是「可核对的计数」——端点 42、模块 116、锚点若干、行数上限。
 * 手写的计数会漂，漂了也没人发现；把判据写成脚本，改完文档跑一次就知道还在不在。
 *
 * 用法：`node scripts/check-architecture-doc.mjs`（退出码 0 = 全部通过）。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DOC = join(ROOT, 'docs/architecture.md')
const text = readFileSync(DOC, 'utf8')
const lines = text.split('\n')
const failures = []
const report = []
const check = (label, bad) => {
  report.push(`${label}：${bad.length === 0 ? 'OK' : 'FAIL ' + bad.join('; ')}`)
  if (bad.length > 0) failures.push(label)
}

// 1) 内部链接可达（相对 docs/ 解析）
const links = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1])
  .filter((href) => !/^https?:/.test(href) && !href.startsWith('#'))
const missingLinks = links.filter((href) => {
  const path = href.split('#')[0]
  return path !== '' && !existsSync(resolve(dirname(DOC), path))
})
check(`内部链接 ${links.length} 个`, missingLinks)

// 2) file:symbol 锚点全部存在（符号名出现在该文件里）
const anchors = [...text.matchAll(/((?:src|scripts|tests|docs)\/[A-Za-z0-9_./-]+\.(?:ts|tsx|mjs|md)):([A-Za-z_$][A-Za-z0-9_$]*)/g)]
const badAnchors = []
for (const [, file, symbol] of anchors) {
  const path = join(ROOT, file)
  if (!existsSync(path)) { badAnchors.push(`${file}（文件不存在）`); continue }
  if (!readFileSync(path, 'utf8').includes(symbol)) badAnchors.push(`${file}:${symbol}`)
}
check(`file:symbol 锚点 ${anchors.length} 个`, badAnchors)

// 3) ENDPOINT_NAMES 条数 = defineEndpoint 表项数
const namesBlock = readFileSync(join(ROOT, 'src/shared.ts'), 'utf8')
  .match(/ENDPOINT_NAMES = \[([\s\S]*?)\] as const/)[1]
const names = namesBlock.split(',').map((name) => name.replace(/\/\/.*$/gm, '').trim()).filter(Boolean)
const definitions = ['src/endpoints.ts', 'src/endpoints-rsshub.ts', 'src/endpoints-source-pack.ts']
  .map((file) => (readFileSync(join(ROOT, file), 'utf8').match(/defineEndpoint\(/g) ?? []).length)
  .reduce((left, right) => left + right, 0)
check(`端点计数 ENDPOINT_NAMES=${names.length} / defineEndpoint=${definitions}`, names.length === definitions ? [] : ['不一致'])

// 4) src/** 每个模块都有归属：非 client 模块逐个点名，client/** 统一归 §4
const walk = (dir, acc = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path, acc)
    else if (/\.(ts|tsx)$/.test(entry.name)) acc.push(path)
  }
  return acc
}
const modules = walk(join(ROOT, 'src'))
const unowned = modules
  .map((path) => relative(join(ROOT, 'src'), path).replace(/\.(ts|tsx)$/, ''))
  .filter((name) => !name.startsWith('client/') && !text.includes('`' + name + '`'))
check(`模块归属 ${modules.length} 个`, unowned)
if (!text.includes('client/**')) failures.push('client/** 归属说明缺失')

// 5) 引用的测试文件与变异条目真实存在
const testFiles = [...new Set([...text.matchAll(/tests\/[A-Za-z0-9_.-]+\.mjs/g)].map((m) => m[0]))]
check(`测试文件引用 ${testFiles.length} 个`, testFiles.filter((file) => !existsSync(join(ROOT, file))))
const mutationTable = readFileSync(join(ROOT, 'scripts/mutation/table.mjs'), 'utf8')
const mutationIds = []
for (const line of lines) {
  if (!line.startsWith('| ') || !line.includes('tests/')) continue
  const columns = line.split('|').map((cell) => cell.trim())
  if (columns.length < 6) continue
  for (const part of columns[4].split(' / ')) {
    const id = part.match(/^`([^`]+)`$/)
    if (id) mutationIds.push(id[1])
  }
}
const uniqueIds = [...new Set(mutationIds)]
check(`变异条目引用 ${uniqueIds.length} 条`, uniqueIds.filter((id) => !mutationTable.includes(`'${id}'`)))

// 6) 长度与开头 10 行的两栏结论
check(`行数 ${lines.length - 1}（上限 405，目标 300–360）`, lines.length - 1 > 405 ? ['超上限'] : [])
const head = lines.slice(0, 10).join('\n')
if (!head.includes('承重决定①') || !head.includes('最大风险①')) failures.push('开头 10 行缺三决定/三风险')

// 7) 不许混入西里尔字符（上一版的笔误类型）
const foreign = text.match(/[\u0400-\u04FF]/g) ?? []
check('外文字符混入', foreign.length > 0 ? [`${foreign.length} 处`] : [])

console.log(report.join('\n'))
console.log(failures.length === 0 ? 'PASS: 0 项失败' : 'FAIL: ' + failures.join(', '))
process.exit(failures.length === 0 ? 0 : 1)
