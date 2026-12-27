/**
 * 零 Node 依赖的线性 HTML 标签扫描基本件（从 `article.ts` 抽出，供正文抽取、日期抽取、
 * feed 自动发现与归档链接抽取共用）。
 *
 * 为什么单独抽出：这些正则原先散在四个模块里，遇到没有闭合标签的外部 HTML 会在每个起点
 * 重扫到文末，退化成 O(标签数 × 全文)（ReDoS）。集中为一份 O(n) 扫描原语后，既消除重复，
 * 又保证不引入任何 `node:*` 或第三方依赖（符合 `docs/pitfalls.md` §1.7b）。
 */
import { decodeEntities } from './html-text.js'

/** 标签头：可选斜杠 + 名字。sticky——只在 lastIndex 处试一次，O(1)。 */
const TAG_HEAD = /<\/?([a-zA-Z][a-zA-Z0-9-]*)/y

/** 一次标签命中的位置与分类（`name` 已转小写）。 */
export interface TagHit {
  readonly name: string
  readonly closing: boolean
  readonly start: number
  readonly end: number
}

/** 去掉 HTML 注释；没有闭合标记的当普通文本留下（与正则同义）。O(n)。 */
export function stripComments(html: string): string {
  let out = ''
  let cursor = 0
  for (;;) {
    const at = html.indexOf('<!--', cursor)
    if (at === -1) return out + html.slice(cursor)
    const end = html.indexOf('-->', at + 4)
    if (end === -1) return out + html.slice(cursor)
    out += html.slice(cursor, at) + ' '
    cursor = end + 3
  }
}

/** 线性遍历正文里的每个标签；不能构成标签的尖括号只前进一个字符。整体 O(n)。 */
export function* eachTag(text: string): Generator<TagHit> {
  let i = 0
  for (;;) {
    const lt = text.indexOf('<', i)
    if (lt === -1) return
    TAG_HEAD.lastIndex = lt
    const head = TAG_HEAD.exec(text)
    if (head === null) {
      i = lt + 1
      continue
    }
    const gt = text.indexOf('>', TAG_HEAD.lastIndex)
    if (gt === -1) return
    yield { name: head[1].toLowerCase(), closing: text[lt + 1] === '/', start: lt, end: gt + 1 }
    i = gt + 1
  }
}

/**
 * 找同名闭合标签的位置。
 *
 * 同一个名字一旦在某个位置之后就再也没有闭合标签，就记下来不再尝试——否则「很多开标签 +
 * 一个闭合标签」的载荷仍会让每个开标签各扫一遍文末，又退回二次行为。
 */
export function makeClosingFinder(text: string, lower: string): (name: string, from: number) => number {
  const exhausted = new Set<string>()
  return (name, from) => {
    if (exhausted.has(name)) return -1
    let searchFrom = from
    for (;;) {
      const at = lower.indexOf('</' + name, searchFrom)
      if (at === -1) {
        exhausted.add(name)
        return -1
      }
      if (text[at + 2 + name.length] === '>') return at
      searchFrom = at + 2
    }
  }
}

/**
 * 把开闭标签之间的整段交给 render 重写（只看第一个同名闭合标签，与惰性正则同义）。
 * 一次前进，整体 O(n)。
 */
export function rewriteTagRegions(
  body: string,
  isTarget: (name: string) => boolean,
  render: (name: string, inner: string) => string,
): string {
  const lower = body.toLowerCase()
  const findClosing = makeClosingFinder(body, lower)
  let out = ''
  let cursor = 0
  for (const hit of eachTag(body)) {
    if (hit.closing || hit.start < cursor || !isTarget(hit.name)) continue
    const closeAt = findClosing(hit.name, hit.end)
    if (closeAt === -1) continue
    const closeEnd = body.indexOf('>', closeAt) + 1
    out += body.slice(cursor, hit.start) + render(hit.name, body.slice(hit.end, closeAt))
    cursor = closeEnd
  }
  return out + body.slice(cursor)
}

/**
 * 从标签串里取属性（大小写不敏感，支持单双引号与无引号）。
 * 属性名前必须有空白，避免 `data-href` 冒充 `href`。
 */
export function attrOf(tag: string, name: string): string | undefined {
  const pattern = new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'<>`]+))', 'i')
  const match = pattern.exec(tag)
  if (match === null) return undefined
  const value = match[1] ?? match[2] ?? match[3]
  return value === undefined ? undefined : decodeEntities(value).trim()
}
