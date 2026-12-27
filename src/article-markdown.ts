/**
 * 正文块 → Markdown 的唯一实现（导出与模型工具共用），零 `node:*`、零第三方依赖、零宿主模块 import。
 *
 * 为什么必须是独立叶子模块：渲染器要能被单测直接 import；若放进 `article.ts`，那份 host-only
 * 模块会把 `node:crypto` 与抓取依赖带进来（`docs/pitfalls.md` §1.7b）。依赖方向单向指向零 node 的
 * `article-text.ts`（`ArticleBlockInput`），因此强类型 `ArticleBlock[]` 与存储 JSON 的宽松记录都能传。
 *
 * 两种语义模式（唯一差异口）：
 * - `'export'`（默认）：导出成用户自己的 Markdown 文件 —— 还原 strong / em / code / link、
 *   段落行首 GFM 块级标记转义、图片写成 `![alt](src)`（缺 `src` 跳过整块）；
 * - `'agent'`：`rss_read_article` 回给模型读 —— 按 spec 决策 11 除 `link` 外只保留纯文本、
 *   不做段落行首转义、图片写成 `[图片] <alt ?? src ?? ''>`（无 `src` 但有 `alt` 时仍告知模型有图）。
 */
import type { ArticleBlockInput } from './article-text.js'

/** Markdown 输出模式：导出文件 vs 模型工具读取。 */
export type MarkdownMode = 'export' | 'agent'

type Block = Record<string, unknown>

/** 块的纯文本：块模型里只有 `text` 是通用字段，宽松读取，缺席即空串。 */
function textOf(block: Block): string {
  // 只接受 string：`String({a:1})` 会写出 `[object Object]`、`String(42)` 会写出数字文本，
  // 两者都是块里没有的内容（AGENTS「不编造数据」）。认不出就留空，由调用方决定跳过。
  return typeof block['text'] === 'string' ? block['text'] : ''
}

/**
 * 一个 run → Markdown；形状认不出（非对象 / `text` 非字符串）返回 `undefined`，
 * 由 `runsToMarkdown` 整份回落到已派生的 `text`，绝不拼出半截文本或丢字。
 *
 * 链接沿用抽取器已过白名单的 `href`，这里不再做 URL 校验（不复制第二套判据）；
 * 仅在 `href` 是非空字符串时输出 `[text](href)`，否则退回纯文本 `text`（不拼空链接 `[text]()`）。
 */
function runToMarkdown(run: unknown, mode: MarkdownMode): string | undefined {
  if (typeof run !== 'object' || run === null) return undefined
  const record = run as Record<string, unknown>
  const text = record['text']
  if (typeof text !== 'string') return undefined
  if (record['kind'] === 'link') {
    const href = record['href']
    return typeof href === 'string' && href !== '' ? '[' + text + '](' + href + ')' : text
  }
  // 模型工具按 spec 决策 11 只还原链接地址，其余样式只保留文字。
  if (mode === 'agent') return text
  switch (record['kind']) {
    case 'strong':
      return '**' + text + '**'
    case 'em':
      return '*' + text + '*'
    case 'code':
      return '`' + text + '`'
    default:
      return text
  }
}

/** runs 数组 → Markdown；非数组、空数组或任一项损坏时返回 `undefined`，由调用方回落 `text`。 */
function runsToMarkdown(value: unknown, mode: MarkdownMode): string | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const parts: string[] = []
  for (const entry of value) {
    const rendered = runToMarkdown(entry, mode)
    if (rendered === undefined) return undefined
    parts.push(rendered)
  }
  return parts.join('')
}

/** 块的内联文本：有合法 `runs` 就逐 run 映射，否则用已派生的 `text`（同一份投影规则）。 */
function inlineOf(block: Block, mode: MarkdownMode): string {
  return runsToMarkdown(block['runs'], mode) ?? textOf(block)
}

/**
 * 列表每个条目的正文：`itemRuns` 只有在「是数组、长度与 `items` 相同、每项也是合法 runs 数组」
 * 时才能按下标取用；任何一项认不出就整份回落 `items` 纯文本。
 *
 * 同一列表里若混出「有的行带地址、有的不带」，读的人无从知道为什么，
 * 所以宁可信 `items` 这一份自洽的纯文本投影。
 */
function listItemBodies(
  items: readonly string[],
  itemRuns: unknown,
  mode: MarkdownMode,
): readonly string[] | undefined {
  if (!Array.isArray(itemRuns) || itemRuns.length !== items.length) return undefined
  const parts: string[] = []
  for (const entry of itemRuns) {
    const rendered = runsToMarkdown(entry, mode)
    if (rendered === undefined) return undefined
    parts.push(rendered)
  }
  return parts
}

/** 标题：`#` × level。GFM 最多 6 级；非法 level 按 1 级处理，不丢标题文字。 */
function headingOf(block: Block, mode: MarkdownMode): string {
  const raw = block['level']
  const level = typeof raw === 'number' && Number.isFinite(raw)
    ? Math.min(6, Math.max(1, Math.trunc(raw)))
    : 1
  return '#'.repeat(level) + ' ' + inlineOf(block, mode)
}

/**
 * 代码块：围栏长度 = 正文里最长连续反引号数 + 1，最少 3。
 *
 * 固定三反引号时，正文里一段 ``` 就会被 Markdown 当成闭栏，后面的内容掉出代码块。
 * 块模型里 `pre` 只有 `text`，没有语言字段；写一个凭空猜的语言会让导出结果撒谎。
 * 正文自带结尾换行时不再补一条，避免围栏前出现空行。
 */
function fencedCodeOf(block: Block): string {
  const text = textOf(block)
  const longest = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return fence + '\n' + text + (text.endsWith('\n') ? '' : '\n') + fence
}

/**
 * 列表：每项一行；有序用 `1. `、无序用 `- `。
 *
 * `items` 是纯文本投影，条目里的链接只存在于 `itemRuns`；能按下标取用时优先 `itemRuns`
 * （长度与形状判据见 `listItemBodies`），否则整份退回 `items` 这一份自洽的纯文本。
 */
function listOf(block: Block, mode: MarkdownMode): string {
  // 只接受 string：数字 / 对象不是块模型里的列表项，`String(...)` 会把它们编成
  // 数字文本或 `[object Object]`。认不出就留空项，位置与条数仍保留。
  const items = Array.isArray(block['items'])
    ? block['items'].map((item) => (typeof item === 'string' ? item : ''))
    : []
  const bodies = listItemBodies(items, block['itemRuns'], mode)
  return items
    .map((item, index) => {
      const body = bodies?.[index] ?? item
      return (block['ordered'] === true ? String(index + 1) + '. ' : '- ') + body
    })
    .join('\n')
}

/**
 * 引用：逐行前缀 `> `，空行只写 `>`（GFM 里裸 `>` 就是空引用行，`> ` 会留尾随空格）。
 *
 * 多行 quote 的每一行都必须加前缀，否则只有第一行进引用，其余行会掉回正文。
 */
function quoteOf(block: Block, mode: MarkdownMode): string {
  return inlineOf(block, mode)
    .split('\n')
    .map((line) => (line === '' ? '>' : '> ' + line))
    .join('\n')
}

/**
 * 段落的最小防护：导出模式下文本以 GFM 块级标记开头时转义标记，保持「这是一段话」的语义。
 *
 * 只对 `p` 块生效、只处理开头：标题 / 引用 / 列表块本来就是结构，不该被转义；行内 `*` / `_`
 * 等也不做整篇 Markdown 转义（已知边界，见 docs/pitfalls.md「待验证」）。
 * 有序列表转义的是 `.` —— 反斜杠只能转义标点，`\1` 不是有效转义，挡不住 `1. `。
 */
function paragraphOf(block: Block, mode: MarkdownMode): string {
  const text = inlineOf(block, mode)
  if (mode === 'agent') return text
  if (/^(?:#{1,6} |[>+\-*] )/.test(text)) return '\\' + text
  return text.replace(/^(\d{1,9})\. /, '$1\\. ')
}

/**
 * 图片：
 * - `'agent'`：`[图片] <alt ?? src ?? ''>`，无 src 但有 alt 时仍告知模型这里有图；
 * - `'export'`：`![alt](src)`，alt 缺席留空方括号，`caption` 丢弃（GFM 无图注位）；
 *   `src` 不是非空字符串时整块跳过，不编造地址。
 */
function imageOf(block: Block, mode: MarkdownMode): string {
  const alt = typeof block['alt'] === 'string' ? block['alt'] : undefined
  const src = typeof block['src'] === 'string' ? block['src'] : undefined
  if (mode === 'agent') return '[图片] ' + (alt ?? src ?? '')
  if (src === undefined || src === '') return ''
  return '![' + (alt ?? '') + '](' + src + ')'
}

/**
 * 表格：GFM 表格（表头行 + 分隔行 + 数据行）。
 *
 * ① `|` 在单元格里转义成 `\|`：不转会凭空多切一列，整行错位比丢格更难发现。
 * ② 对齐只能**整列**（GFM 没有逐格对齐）：`align` 逐列取 left/center/right/undefined，
 *    分隔行相应写 `:---` / `:---:` / `---:` / `---`。列数按最宽的一行补齐，每行列数一致
 *    才是合法表格。
 * ③ 没有 `header` 时输出一行**等长空表头**，不把首行数据提成表头：GFM 必须有表头行，而提上去
 *    会把一条数据变成表头（语义被改，也与阅读器里看到的行不同）。
 */
function tableOf(block: Block): string {
  const cellsOf = (value: unknown): string[] | undefined => {
    if (!Array.isArray(value)) return undefined
    // 非字符串单元格留空串：行 / 表头仍按原列数保留位置，但不把数字或对象编成文本。
    return value.map((cell) => (typeof cell === 'string' ? cell : '').replace(/\|/g, '\\|'))
  }
  const header = cellsOf(block['header'])
  const rows = Array.isArray(block['rows'])
    ? block['rows'].map(cellsOf).filter((row): row is string[] => row !== undefined)
    : []
  // 不用 Math.max(...arr)：超多行表格展开参数会触发 RangeError 栈溢出
  let width = header?.length ?? 0
  for (const row of rows) {
    if (row.length > width) width = row.length
  }
  if (width === 0) return ''
  const lineOf = (cells: readonly string[]): string => {
    const padded = [...cells]
    while (padded.length < width) padded.push('')
    return '| ' + padded.join(' | ') + ' |'
  }
  const align = Array.isArray(block['align']) ? block['align'] : []
  const separator = Array.from({ length: width }, (_, index) => {
    switch (align[index]) {
      case 'left':
        return ':---'
      case 'center':
        return ':---:'
      case 'right':
        return '---:'
      default:
        return '---'
    }
  })
  return [
    lineOf(header ?? []),
    '| ' + separator.join(' | ') + ' |',
    ...rows.map(lineOf),
  ].join('\n')
}

function blockToMarkdown(block: Block, mode: MarkdownMode): string {
  switch (block['kind']) {
    case 'h':
      return headingOf(block, mode)
    case 'pre':
      return fencedCodeOf(block)
    case 'p':
      return paragraphOf(block, mode)
    case 'list':
      return listOf(block, mode)
    case 'quote':
      return quoteOf(block, mode)
    case 'img':
      return imageOf(block, mode)
    case 'table':
      return tableOf(block)
    default:
      // 未知块回落：按纯文本输出，不产生空段也不堆标记。
      return textOf(block)
  }
}

/**
 * 块列表 → Markdown 文本：块间空行分隔，末尾不追加多余空行；空列表回空串。
 *
 * 纯函数、无状态：输入端到输出端只由块内容与 `mode` 决定，重复调用结果逐字相同。
 */
export function renderArticleMarkdown(
  blocks: readonly ArticleBlockInput[],
  mode: MarkdownMode = 'export',
): string {
  // 跳过整块（例如 export 模式下缺 src 的图片）时不留下空段：空串块会被 join 折成连续空行。
  return blocks
    .map((block) => blockToMarkdown(block, mode))
    .filter((markdown) => markdown !== '')
    .join('\n\n')
}
