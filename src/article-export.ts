/**
 * 导出服务（宿主侧）：文件名、目录解析、原子写盘与一次导出的编排。
 *
 * 为什么这些放在一个 host 模块里（票 02）：
 *  - 文件名与目录展开是两个纯函数，测试直接 import，不需要真机；
 *  - 写盘照 `src/storage/config-file.ts` 的原子协议**内联第三份**，而不是抽公共 helper ——
 *    仓库已经明确选择「各自内联同一协议」（config / settings），此时抽共享层只会扩大改动面；
 *  - 编排层把「取正文」与「写文件」作为注入依赖：取数走 `article-load.ts` 的同一条判据，
 *    测试用真实内存 store 观察用户状态，不注入假 store。
 *
 * 文件内容 = front matter（本文件 `frontMatterOf` + `frontMatterBlockOf`）+ 正文。
 */
import { randomUUID } from 'node:crypto'
import {
  closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ArticleLoadResult } from './article-load.js'
import type { ItemRecord } from './domain.js'
import type { ReaderStore } from './store.js'
import { renderArticleMarkdown } from './article-markdown.js'

/**
 * 默认导出目录：原样存 `~`，运行时展开。
 *
 * 这个字面量只在这里出现一次；`config.ts` 的 `z.string().default(...)` 直接引用本常量，
 * 避免默认值在宿主配置里再抄一份（票 06 不再改 `config.ts`）。
 */
export const DEFAULT_EXPORT_DIR = '~/.rss-reader'

/** 跨平台文件名非法字符：Windows 的保留集 + POSIX 路径分隔符。 */
const INVALID_FILE_NAME_CHARS = /[/\\:*?"<>|]/g
/** C0 / C1 控制字符：文件名里不承载任何显示语义，直接去掉。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g
const TITLE_MAX_CODE_POINTS = 40

/**
 * 标题 → 文件名里那一段。规则逐条照 spec：
 * 保留中文标点；去掉路径分隔符与跨平台非法字符、控制字符、首尾空白、结尾的 `.`；
 * 空白折成 `-`；连续 `-` 折叠；按**码点**截断 40（不切坏代理对）；清空后回落 `article`。
 *
 * 非法字符选择**删除**而不是替换：若替换成 `-`，一个全非法字符的标题会变成 `-`，
 * 永远走不到「回退 article」这条分支；删除才能让「标题里没有可用字符」如实暴露出来。
 */
function cleanTitleForFileName(title: string): string {
  let cleaned = title.replace(CONTROL_CHARS, '').replace(INVALID_FILE_NAME_CHARS, '')
  cleaned = cleaned.trim()
  cleaned = cleaned.replace(/\.+$/, '')
  cleaned = cleaned.replace(/\s+/g, '-')
  cleaned = cleaned.replace(/-+/g, '-')
  cleaned = cleaned.replace(/^-+|-+$/g, '')

  const codePoints = [...cleaned]
  if (codePoints.length > TITLE_MAX_CODE_POINTS) {
    cleaned = codePoints.slice(0, TITLE_MAX_CODE_POINTS).join('')
  }
  // 截断可能把一个尾随的 `.` / `-` 留在末尾：文件名不以分隔符或点结尾，统一收一次。
  cleaned = cleaned.replace(/\.+$/, '').replace(/-+$/, '')
  return cleaned === '' ? 'article' : cleaned
}

/**
 * `<day>-<清洗后的标题>-<id 前 8 位>.md`。
 *
 * id 后缀同时承担「同篇幂等」与「同名不同篇不互相覆盖」：条目 id 是 32 位小写十六进制，
 * 前 8 位足够把生日悖论风险压到可接受范围（spec 已接受该风险，不为此加长）。
 * `day` 由调用方按读者本地日算好传入，这里不重算（宿主不猜时区）。
 */
export function exportFileName(title: string, day: string, itemId: string): string {
  return `${day}-${cleanTitleForFileName(title)}-${itemId.slice(0, 8)}.md`
}

/**
 * 配置里的导出目录 → 真实路径。**唯一的展开点**：`''` / 纯空白回默认，`~` / `~/` 展开，
 * 其余原样返回；不判绝对性 —— 那是端点写盘前的第二道判据（spec 的分层）。
 */
export function resolveExportDir(raw: string): string {
  const trimmed = raw.trim()
  const value = trimmed === '' ? DEFAULT_EXPORT_DIR : trimmed
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return value
}

/**
 * front matter 的键集合：**允许出现的六个键，不是恒有六个**。
 *
 * 顺序即输出顺序（`title` / `link` / `author` / `publishedAt` / `feed` / `savedAt`）；
 * `author` / `publishedAt` / `feed` 没有值时整条键不出现，不写空串 —— 空值与缺省不可混用。
 */
export interface FrontMatterFields {
  readonly title: string
  readonly link: string
  readonly author?: string
  readonly publishedAt?: string
  readonly feed?: string
  readonly savedAt: string
}

/**
 * 条目的可追溯元数据 → front matter 键值（纯函数，键序固定）。
 *
 * `title` / `link` 是条目身份的必填字段，空串也照写；`author` / `publishedAt` 是可选字段，
 * 缺省（或空串）即省略该键。`feed` 由调用方查 `store.listFeeds()` 得到**订阅标题**后传入：
 * 找不到该源传 `undefined`，这里省略该键，绝不拿 feed id 顶替。
 */
export function frontMatterOf(
  item: Pick<ItemRecord, 'title' | 'link' | 'author' | 'publishedAt'>,
  feedTitle: string | undefined,
  savedAt: string,
): FrontMatterFields {
  // 空串与缺省同义：可选键不写一个没有内容的值；标题 / 链接不走这条，空串也照写。
  const author = item.author === '' ? undefined : item.author
  const publishedAt = item.publishedAt === '' ? undefined : item.publishedAt
  const feed = feedTitle === '' ? undefined : feedTitle
  return {
    title: item.title,
    link: item.link,
    ...(author === undefined ? {} : { author }),
    ...(publishedAt === undefined ? {} : { publishedAt }),
    ...(feed === undefined ? {} : { feed }),
    savedAt,
  }
}

/**
 * front matter → 文本块 `---\n…---\n\n`（结尾空行让正文与头部恰好隔一行）。
 *
 * 值一律 `JSON.stringify`：YAML 1.2 是 JSON 超集，所以 `title: "含 \" 引号"` 之类
 * 由序列化器保证合法，不手写第二套转义规则。
 */
export function frontMatterBlockOf(fields: FrontMatterFields): string {
  const lines = Object.entries(fields).map(([key, value]) => key + ': ' + JSON.stringify(value))
  return '---\n' + lines.join('\n') + '\n---\n\n'
}

/**
 * 原子写导出文件：同目录临时文件 → `wx` + 0600 → 写 → fsync → close → rename。
 *
 * 临时文件必须与目标同目录：跨卷 rename 会 `EXDEV`，失败路径会变得不可测。
 * 父目录按 0700 创建；**已存在的目录不改权限**（不 chmod 用户已有的目录，与存储根同一条纪律）。
 * 失败先把临时文件删掉再抛错：错误消息同时带目标路径与 errno 原文，调用方据此提示用户去查磁盘/权限。
 */
export function writeExportFile(path: string, content: string): void {
  const dir = dirname(path)
  const tmp = join(dir, '.' + randomUUID() + '.tmp')
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // 'wx' + 0600：临时文件也必须是 0600，否则 rename 之后权限就跟着放宽了。
    const fd = openSync(tmp, 'wx', 0o600)
    try {
      writeFileSync(fd, content, 'utf8')
      // fsync 才让「rename 之后的内容」在掉电后真的还在；只 rename 只保证「要么旧要么新」。
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, path)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch (cleanupError) {
      throw new Error(
        `写导出文件 ${path} 失败：${String(error)}；清理临时文件 ${tmp} 也失败：${String(cleanupError)}`,
        { cause: error },
      )
    }
    throw new Error(`写导出文件 ${path} 失败（临时文件已清理，原文件未动）：${String(error)}`, {
      cause: error,
    })
  }
}

/** 一次导出需要的宿主依赖；测试只替换 `load` / `writeFile`，store 用真实内存实现。 */
export interface ExportDeps {
  readonly store: ReaderStore
  readonly load: (itemId: string) => Promise<ArticleLoadResult>
  readonly writeFile: (path: string, content: string) => void
  /** 已解析、已确认绝对路径的导出目录。 */
  readonly dir: string
  /** 保存时刻（ISO 8601 UTC）；票 04 的 front matter 会用它，本票只由调用方透传。 */
  readonly savedAt: string
}

export type ExportResult =
  | { readonly ok: true; readonly path: string; readonly bytes: number }
  | {
    readonly ok: false
    readonly code: 'not-found' | 'no-article' | 'cooldown' | 'write-failed'
    readonly message: string
  }

const noArticle = (message: string): ExportResult => ({ ok: false, code: 'no-article', message })

/**
 * 导出一次：取正文（与阅读同一条 `loadArticle` 判据）→ 计算路径 → 原子写盘。
 *
 * 失败语义按 spec：无正文 / 抓取失败 / 空块列表一律 `no-article` 且**不调用写盘**；
 * 冷却与 not-found 原样透传；写盘失败回 `write-failed` 并带 errno 原文。
 * 只读 store（标题）并调用注入的 `load` / `writeFile`；绝不碰 readAt / starred / keptUnread / tags。
 */
export async function exportArticle(
  deps: ExportDeps,
  input: { itemId: string; day: string },
): Promise<ExportResult> {
  const loaded = await deps.load(input.itemId)
  switch (loaded.kind) {
    case 'not-found':
      return { ok: false, code: 'not-found', message: '条目不存在：' + input.itemId }
    case 'cooldown':
      // 文案由 article-load 统一算（与正文端点同一个句子），导出侧不再拼一次。
      return { ok: false, code: 'cooldown', message: loaded.message }
    case 'failed':
      // 对用户而言「抓取失败」不是「你填错了」，而是「这篇没有可导出的正文」。
      return noArticle('正文抓取失败：' + loaded.reason)
    case 'no-link':
      // 取数路径对无链接回 bad-request；导出必须映射成 no-article（spec 的例外）。
      return noArticle('该条目没有可抓取的链接')
    case 'cached':
    case 'fetched': {
      const blocks = loaded.article.blocks
      if (blocks === undefined || blocks.length === 0) {
        return noArticle('这篇条目没有可导出的正文（正文块为空）')
      }
      const item = deps.store.item(input.itemId)
      if (item === undefined) {
        return { ok: false, code: 'not-found', message: '条目不存在：' + input.itemId }
      }
      // 块数组非空不等于有正文：全是空白时渲染结果也是空串。此时必须拒绝写盘，
      // 否则会产出一个「只有 front matter、没有正文」的文件，而「保存成功」会变成谎话。
      const body = renderArticleMarkdown(blocks)
      if (body.trim() === '') {
        return noArticle('这篇条目没有可导出的正文（正文为空）')
      }
      const path = join(deps.dir, exportFileName(item.title, input.day, input.itemId))
      // feed 取订阅配置里的标题（`record.title`），不是 feed id；找不到该源时省略该键。
      const feedTitle = deps.store.listFeeds().find(([feedId]) => feedId === item.feedId)?.[1].title
      const content = frontMatterBlockOf(frontMatterOf(item, feedTitle, deps.savedAt)) + body + '\n'
      try {
        deps.writeFile(path, content)
      } catch (error) {
        return {
          ok: false,
          code: 'write-failed',
          message: '写文件失败：' + (error instanceof Error ? error.message : String(error)),
        }
      }
      return { ok: true, path, bytes: Buffer.byteLength(content, 'utf8') }
    }
  }
}
