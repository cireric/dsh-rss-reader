/**
 * 端点**双向线契约**（纯 `import type` 叶子，零运行时依赖、零 `zod`）：
 *  - 请求：`EndpointPayloads`（端点名 → 客户端合法请求形状）+ `RpcPayloadArgs<K>`；
 *  - 回包：`EndpointReplies`（端点名 → handler 的 `ok` 值）+ `EndpointWireReply<K>`；
 *  - 带账集合：`AccountEndpoint`（编译期强制与 `endpoints.ts` 的 `carriesAccount: true` 一一对应）。
 *
 * 为什么合并自原 `endpoint-replies.ts`（架构审查 #c1 / ADR-0003 后续）：
 *  - 此前只有回包有类型，43 处客户端 `rpc(...)` 入参全是 `unknown`，改入参声明不会让客户端编译失败；
 *  - 直接把 `zod` 的 `z.input` 导到客户端会把 `zod` 拉进客户端类型程序，且 `z.preprocess` 会把输入擦成 `unknown`；
 *  - 独立成纯类型叶子后客户端 0 字节、0 依赖；宿主侧由 `endpoint-spec.ts` 的 `EndpointTable`
 *    反向核对每个端点的 `EndpointPayloads[K]` 确实可赋给其 Zod schema 的输入类型。
 *
 * **带账端点**（markRead / unmarkRead / cleanup / toggleKeepUnread / toggleStar）的 `EndpointReplies`
 * 值是 **handler 回包**，不含 `unread` / `perFeedUnread`：那两项由 dispatch 按 `carriesAccount`
 * 合并。客户端看到的 wire 类型由 `EndpointWireReply` 叠加 `UnreadAccount`。
 */
import type { ViewPreferences } from './preferences.js'
import type { TunableKey } from './settings-schema.js'
import type {
  ArticlePayload, BackfillReport, CleanupResult, CuratedSourceEntry, DiscoveryResult,
  DuplicateHintView, Endpoint, ExploreCatalogPage, FolderView, OpmlExportResult, OpmlImportResult,
  Overview, ProbeResult, RsshubSettingsSnapshot, RsshubTestResult, SearchPage, SettingsSnapshot,
  SourcePackSnapshot, TagView, TranslateBatchResult, TranslateInfo,
} from './shared.js'
import type { TargetLanguage } from './translate-copy.js'
import type { UnreadAccount } from './unread.js'

/** 回包由 dispatch 追加未读账的端点；编译期与 `carriesAccount: true` 逐条绑定。 */
export type AccountEndpoint = 'markRead' | 'unmarkRead' | 'cleanup' | 'toggleKeepUnread' | 'toggleStar'

/** 显示窗 wire 片段（`from` / `to` 半开区间 + `todayFrom` 三联拆分起点）。 */
export interface WindowWirePayload {
  readonly from?: string | null
  readonly to?: string | null
  readonly todayFrom?: string | null
}

/** 浏览范围 + 显示窗（`overview` / `refresh` 共用）。 */
export interface BrowseWirePayload extends WindowWirePayload {
  readonly feedId?: string | null
  readonly folder?: string | null
  readonly tagId?: string | null
}

/**
 * 五个带账端点的业务入参（不含显示窗；显示窗由 `account-mirror.ts` 在发请求前统一并入）。
 */
export interface AccountActionPayloads {
  markRead: {
    readonly itemIds?: readonly string[] | null
    readonly skipKept?: boolean | null
    readonly before?: string | null
    readonly feedId?: string | null
    readonly folder?: string | null
    readonly tagId?: string | null
    readonly all?: boolean | null
    readonly starred?: boolean | null
    readonly dryRun?: boolean | null
  }
  unmarkRead: {
    readonly itemIds: readonly string[]
  }
  cleanup: {
    readonly dryRun?: boolean
  }
  toggleKeepUnread: {
    readonly itemId: string
  }
  toggleStar: {
    readonly itemId: string
  }
}

/**
 * 43 个端点的客户端请求契约：
 *  - `noPayload` 端点标 `undefined`（调用时可省 payload）；
 *  - `emptyAsObject` 端点带 `| undefined`（调用时可省 payload，也可传对象）；
 *  - 其余 31 个端点必须传入精确形状。
 */
export interface EndpointPayloads {
  overview: (BrowseWirePayload & { readonly cursor?: string | null }) | undefined
  refresh: (BrowseWirePayload & { readonly refreshFeedId?: string | null }) | undefined
  markRead: AccountActionPayloads['markRead'] & WindowWirePayload
  unmarkRead: AccountActionPayloads['unmarkRead'] & WindowWirePayload
  toggleStar: AccountActionPayloads['toggleStar'] & WindowWirePayload
  toggleKeepUnread: AccountActionPayloads['toggleKeepUnread'] & WindowWirePayload
  article: { readonly itemId: string }
  exportArticle: { readonly itemId: string; readonly day: string }
  backfillHistory: { readonly feedId: string; readonly archiveUrl: string; readonly limit?: number }
  duplicateHints: { readonly itemIds?: readonly string[] | null }
  cleanup: (AccountActionPayloads['cleanup'] & WindowWirePayload) | undefined
  opmlExport: undefined
  opmlImport: { readonly opml: string }
  addFeed: { readonly url: string }
  removeFeed: { readonly url: string }
  discoverFeeds: { readonly url: string }
  probeFeeds: { readonly urls: readonly string[] }
  viewPreferences: undefined
  saveViewPreferences: { readonly preferences: ViewPreferences }
  saveReadingProgress: { readonly itemId: string; readonly contentVersion: string; readonly ratio: number }
  searchItems: {
    readonly text: string
    readonly feedId?: string
    readonly feedIds?: readonly string[]
    readonly tagId?: string
    readonly read?: 'read' | 'unread'
    readonly starred?: boolean
    readonly from?: string
    readonly to?: string
    readonly cursor?: string
  }
  listFolders: undefined
  createFolder: { readonly name: string }
  renameFolder: { readonly from: string; readonly to: string }
  deleteFolder: { readonly name: string }
  moveFeedToFolder: { readonly feedId: string; readonly folder: string | null }
  reorderFeeds: { readonly ids: readonly string[] }
  listTags: undefined
  createTag: { readonly name: string }
  renameTag: { readonly id: string; readonly name: string }
  deleteTag: { readonly id: string }
  setItemTags: { readonly itemId: string; readonly tagIds: readonly string[] }
  settings: undefined
  saveSettings:
    | { readonly patch: Partial<Record<TunableKey, string | number | boolean>> }
    | { readonly resetToDefaults: true }
  testRsshub: { readonly base: string }
  rsshubSettings: undefined
  saveRsshubSettings: {
    readonly instances: readonly string[]
    readonly hiddenNamespaces?: readonly string[]
    readonly hideNsfw?: boolean
  }
  sourcePack: undefined
  saveSourcePack: { readonly entries: readonly CuratedSourceEntry[]; readonly restoreSeed?: boolean }
  exploreCatalog: {
    readonly q?: string | null
    readonly category?: string | null
    readonly namespace?: string | null
    readonly hideNsfw?: boolean | null
    readonly onlyRunnable?: boolean | null
    readonly limit?: number | null
    readonly cursor?: string | null
  } | undefined
  exploreBuildUrl: {
    readonly namespace: string
    readonly path: string
    readonly values: Readonly<Record<string, string>>
  }
  translateBatch: {
    readonly target: TargetLanguage
    readonly title?: string | null
    readonly items: ReadonlyArray<{ readonly id: string; readonly text: string }>
  }
  translateInfo: Readonly<Record<string, never>> | undefined
}

/** 编译期穷尽检查：`EndpointPayloads` 必须覆盖 `Endpoint` 的全部键。 */
type AssertTrue<T extends true> = T
export type _CheckEndpointPayloadsExhaustive = AssertTrue<
  Exclude<Endpoint, keyof EndpointPayloads> extends never
    ? (Exclude<keyof EndpointPayloads, Endpoint> extends never ? true : false)
    : false
>

/** 客户端 `rpc(endpoint, ...args)` 参数元组：允许省略的端点才能不传 payload。 */
export type RpcPayloadArgs<K extends Endpoint> =
  undefined extends EndpointPayloads[K]
    ? [payload?: EndpointPayloads[K], signal?: AbortSignal]
    : [payload: EndpointPayloads[K], signal?: AbortSignal]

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
