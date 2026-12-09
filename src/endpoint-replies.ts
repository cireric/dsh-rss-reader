/**
 * 端点回包的**唯一类型契约**：端点名 → handler 的 `ok` 值。
 *
 * 为什么单独成文件（2026-11-30，架构改进候选 4）：
 *  - `EndpointSpec.to` 原先返回 `RpcResult<unknown>`，handler 的具体回包类型在表里被擦掉；
 *    客户端只能在 40 处 `rpc<…>` 里手写形状（其中 21 处是内联对象），handler 改名不会被抓住。
 *  - 这张 map 反过来由 `endpoint-spec.ts` 的 `EndpointTable` 注解消费：表项必须交出一个
 *    可赋给 `EndpointReplies[K]` 的回包，少给必需字段即编译错误。
 *
 * 为什么放根级叶子而不是 `shared.ts`：它要同时被宿主（端点表）与客户端（rpc 类型）引用；
 * 这里只 import type，编译后零运行时依赖，客户端类型程序不会拖进 host 模块图。
 *
 * **带账端点**（markRead / unmarkRead / cleanup / toggleKeepUnread / toggleStar）的 map 值
 * 是 **handler 回包**，不含 `unread` / `perFeedUnread`：那两项由 dispatch 按 `carriesAccount`
 * 合并。客户端看到的 wire 类型由 `EndpointWireReply` 叠加 `UnreadAccount`。
 */
import type { Endpoint } from './shared.js'
import type { ViewPreferences } from './preferences.js'
import type { UnreadAccount } from './unread.js'
import type {
  ArticlePayload, BackfillReport, CleanupResult, DiscoveryResult, DuplicateHintView,
  ExploreCatalogPage, FolderView, OpmlExportResult, OpmlImportResult, Overview, ProbeResult,
  RsshubSettingsSnapshot, RsshubTestResult, SearchPage, SettingsSnapshot, SourcePackSnapshot,
  TagView, TranslateBatchResult, TranslateInfo,
} from './shared.js'

/** 回包由 dispatch 追加未读账的端点；与 `carriesAccount: true` 的声明逐条对应。 */
export type AccountEndpoint = 'markRead' | 'unmarkRead' | 'cleanup' | 'toggleKeepUnread' | 'toggleStar'

export interface EndpointReplies {
  overview: Overview
  refresh: Overview
  /** dryRun 只回条数；范围路径回被标 id（ADR-0008）。 */
  markRead: { count: number } | { changed: number; ids?: string[] }
  unmarkRead: { changed: number }
  toggleStar: { itemId: string; starred: boolean }
  toggleKeepUnread: { itemId: string; keptUnread: boolean }
  article: ArticlePayload
  /** 导出产物：完整绝对路径与文件字节数（票 02 起；front matter 在文件内容里）。 */
  exportArticle: { path: string; bytes: number }
  /** 不带 `unread`：账目由 dispatch 追加（见文件头）。 */
  cleanup: Omit<CleanupResult, 'unread'>
  opmlExport: OpmlExportResult
  opmlImport: OpmlImportResult
  addFeed: OpmlImportResult
  removeFeed: { removed: number; items: number }
  discoverFeeds: DiscoveryResult
  probeFeeds: ProbeResult[]
  viewPreferences: { preferences: ViewPreferences }
  saveViewPreferences: { preferences: ViewPreferences }
  saveReadingProgress: { ratio: number }
  duplicateHints: { hints: DuplicateHintView[] }
  searchItems: SearchPage
  listFolders: { folders: FolderView[] }
  createFolder: { folders: FolderView[] }
  renameFolder: { folders: FolderView[] }
  deleteFolder: { folders: FolderView[]; detached: number }
  moveFeedToFolder: { folders: FolderView[] }
  reorderFeeds: { feedOrder: string[] }
  listTags: { tags: TagView[] }
  /** 新建 / 改名回的是存储记录（TagRecord），与 TagView 的必填字段同形。 */
  createTag: { tag: { id: string; name: string; createdAt: string } }
  renameTag: { tag: { id: string; name: string; createdAt: string } }
  deleteTag: { deleted: boolean }
  setItemTags: { itemId: string; tags: TagView[] }
  settings: { settings: SettingsSnapshot }
  saveSettings: { settings: SettingsSnapshot }
  testRsshub: RsshubTestResult
  rsshubSettings: { rsshub: RsshubSettingsSnapshot }
  saveRsshubSettings: { rsshub: RsshubSettingsSnapshot }
  sourcePack: { sourcePack: SourcePackSnapshot }
  saveSourcePack: { sourcePack: SourcePackSnapshot; dropped: number; restored: number }
  backfillHistory: BackfillReport
  exploreCatalog: ExploreCatalogPage
  exploreBuildUrl: { url: string }
  translateBatch: TranslateBatchResult
  translateInfo: TranslateInfo
}

/** 客户端从 `rpc` 拿到的类型：handler 回包 + dispatch 合并的未读账。 */
export type EndpointWireReply<K extends Endpoint> =
  EndpointReplies[K] & (K extends AccountEndpoint ? UnreadAccount : {})
