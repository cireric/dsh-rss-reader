/**
 * 正文块 → Markdown（导出用），零 `node:*`、零第三方依赖、零宿主模块 import。
 *
 * 为什么必须是独立叶子模块（票 02）：渲染器要能被单测直接 import；若放进 `article.ts`，
 * 那份 host-only 模块会把 `node:crypto` 与抓取依赖带进来（`docs/pitfalls.md` §1.7b）。
 * 入参刻意用 `Record<string, unknown>` 而不是 `ArticleBlock` —— 依赖方向只能单向：
 * `article.ts` → 本模块，反过来会把宿主依赖拖进任何想复用渲染器的纯模块。
 *
 * 本票只实现段落、标题、代码围栏与可映射的 run（text / strong / link）；em / code、
 * 列表 / 引用 / 图片 / 表格由票 05 补。其余块暂时按 `text` 回落到纯文本 —— 宁可少标记，
 * 也不在这里编造块里没有的字段（例如 `pre` 没有语言字段，围栏就不写语言）。
 */
type Block = Record<string, unknown>

/** 块的纯文本：块模型里只有 `text` 是通用字段，宽松读取，缺席即空串。 */
function textOf(block: Block): string {
  return typeof block['text'] === 'string' ? block['text'] : String(block['text'] ?? '')
}

/**
 * 一个 run → Markdown。
 *
 * 只映射本票承诺的三种；`em` / `code` 与未知 run 保留文字（不加标记），票 05 再补。
 * 链接沿用抽取器已过白名单的 `href`，这里不再做 URL 校验（不复制第二套判据）。
 */
function runToMarkdown(run: unknown): string {
  if (typeof run !== 'object' || run === null) return ''
  const record = run as Record<string, unknown>
  const text = typeof record['text'] === 'string' ? record['text'] : ''
  switch (record['kind']) {
    case 'strong':
      return '**' + text + '**'
    case 'link': {
      const href = typeof record['href'] === 'string' ? record['href'] : ''
      return '[' + text + '](' + href + ')'
    }
    default:
      return text
  }
}

/** 块的内联文本：有 `runs` 就逐 run 映射，没有就用已派生的 `text`（同一份投影规则）。 */
function inlineOf(block: Block): string {
  const runs = block['runs']
  if (Array.isArray(runs)) return runs.map(runToMarkdown).join('')
  return textOf(block)
}

/** 标题：`#` × level。GFM 最多 6 级；非法 level 按 1 级处理，不丢标题文字。 */
function headingOf(block: Block): string {
  const raw = block['level']
  const level = typeof raw === 'number' && Number.isFinite(raw)
    ? Math.min(6, Math.max(1, Math.trunc(raw)))
    : 1
  return '#'.repeat(level) + ' ' + inlineOf(block)
}

/**
 * 代码块：三反引号围栏，**不带语言**。
 *
 * 块模型里 `pre` 只有 `text`，没有语言字段；写一个凭空猜的语言会让导出结果撒谎。
 * 正文自带结尾换行时不再补一条，避免围栏前出现空行。
 */
function fencedCodeOf(block: Block): string {
  const text = textOf(block)
  return '```\n' + text + (text.endsWith('\n') ? '' : '\n') + '```'
}

function blockToMarkdown(block: Block): string {
  switch (block['kind']) {
    case 'h':
      return headingOf(block)
    case 'pre':
      return fencedCodeOf(block)
    case 'p':
      return inlineOf(block)
    default:
      // 票 05 之前的回落：不认识的块按纯文本输出，不产生空段也不堆标记。
      return textOf(block)
  }
}

/**
 * 块列表 → Markdown 文本：块间空行分隔，末尾不追加多余空行；空列表回空串。
 *
 * 纯函数、无状态：输入端到输出端只由块内容决定，同一次导出重复调用结果逐字相同。
 */
export function renderArticleMarkdown(blocks: readonly Record<string, unknown>[]): string {
  return blocks.map(blockToMarkdown).join('\n\n')
}
