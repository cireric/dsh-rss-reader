# 功能状态

> 版本 **0.3.0**（含 R1–R7、R8a/R8b、R9、R11、R12、R14）· 更新 2026-11-29 · `main` = `704a085`（领先 `origin/main` 1 个提交，未 push）；远端 tag 有 `v0.1.0` / `v0.2.0` / `v0.3.0`（`a73635f`，落后 `origin/main` 53 个提交）；R15 + R15-04/05 + FR-01 已合入 `main`（**未发版**，排期见 `docs/PLAN.md` 阶段 3），`package.json` 仍是 0.3.0、无 npm publish（本插件 `private: true`）
>
> 状态词只有五个，按「证据离真机有多远」排：
> **已落地**（代码在 `src/`、门槛绿）→ **隔离 smoke**（测试或合成夹具通过）→ **真机确认**（活体宿主装载过）→
> **待拍板** / **已跳过**。
> 证据写**来源**（哪个测试文件 / 哪一轮真机），不写「已验证」这种没有落点的话。
> 源码位置写**文件 + 符号**，不写行号 —— 行号会漂，符号不会（`docs/pitfalls.md` §1.1 的同类教训）。

## 能力清单

| 能力 | 状态 | 源码落点 | 证据 |
|---|---|---|---|
| 本地全文搜索（F01） | 已落地 · 隔离 smoke | `src/search-worker.ts`、`src/search.ts`、端点 `searchItems` | `tests/search.test.mjs`、`tests/search-upgrade.test.mjs`（含 v1 旧库升级） |
| 文件夹导航与筛选（F02） | 已落地 · 隔离 smoke | `src/folders.ts`、`src/client/feed-nav.tsx`、端点 `listFolders/createFolder/renameFolder/deleteFolder/moveFeedToFolder` | `tests/folder-storage.test.mjs`、`folder-browse.test.mjs`、`folder-endpoints.test.mjs` |
| 文章标签（F03） | 已落地 · 隔离 smoke | `src/tags.ts`、`tags`/`item_tags` 表、端点 `listTags/createTag/renameTag/deleteTag/setItemTags` | `tests/tag-storage.test.mjs`、`tag-browse.test.mjs`、`tag-endpoints.test.mjs` |
| Agent 只读工具（F04） | 已落地 · **真机确认** | `src/tools.ts`（`rss_search`/`rss_list_feeds`/`rss_read_article`） | `tests/tools.test.mjs`；M3 03 轮真机工具面 56 个工具 |
| `rss_update_item`（F04 写工具） | 已落地 · **真机确认** | `src/tools.ts`（逐次审批的 `pre-execute`） | `tests/tools.test.mjs`；M3 03 轮真机 |
| 订阅前发现候选（F05） | 已落地 · **真机确认** | `src/subscribe.ts` 的 `discoverCandidates`、端点 `discoverFeeds` | `tests/discover.test.mjs`、`subscribe.test.mjs`；M4 01 轮真机 |
| 订阅健康与刷新反馈（F06） | 已落地 · **真机确认** | `src/feed-intent.ts`、`src/shared.ts` 的 `feedHealthOf`、`RefreshRun` | `tests/refresh.test.mjs`、`store-sqlite.test.mjs`；M4 02 轮真机 |
| 阅读偏好与预计时长（F07） | 已落地 · **真机确认** | `src/preferences.ts` 的 `ReadingPreferences`、`src/shared.ts` 的 `estimateReadingMinutes`、`src/client/article-pane.tsx` | `tests/reading.test.mjs`、`nav-persistence.test.mjs`、`scroll-dom.test.mjs`；M5 01 轮真机 |
| 已缓存正文阅读进度（F07） | 已落地 · **真机确认** | `src/article.ts` 的 `contentVersionOf`、`reading_progress` 表、端点 `saveReadingProgress` | `tests/reading-progress.test.mjs`；M5 02 轮真机（真实库已写入 1 条进度） |
| 跨源重复提示（F08） | 已落地 · **真机确认** | `src/duplicates.ts`、`items.link_key` 派生列、端点 `duplicateHints` | `tests/duplicates.test.mjs`；M5 03 轮真机（真实库 link_key 无空值） |
| 时间范围筛选与未读拆分（R1） | 已落地 · **真机确认** | `src/display-window.ts`（日界唯一裁决者）、`src/client/window-control.ts`（唯一窗口载荷构造器）、`src/unread.ts` 的 `accountOf` / `unreadSplitSql` / `countUnreadSplit`、`src/store-sqlite.ts` 的 `WINDOW_FILTER`、`src/item-page.ts` 的 `fenceKeyOf` | `tests/display-window.test.mjs` 8 条（含 `TZ=America/New_York` 的 23/25 小时日）、`time-window-endpoints.test.mjs` 15 条、`unread-accounting.test.mjs` 17 条、`scroll-dom.test.mjs` 的 `R1-03`/`R1-04` 用例；`tests/perf/overview-scale.test.mjs`（10 万行索引计划与耗时预算）；真机三步 2026-11-21 复核通过（装载 / 日志 / 路由；行为面见下「没覆盖到的」） |
| 阅读位置恢复（R2） | 已落地 · **真机确认** | `src/preferences.ts` 的 `ViewPreferences.lastItemId` / `lastListScrollTop`、`src/client/store.ts` 的 `applyRestoredView` / `takeListScrollTop` / `flushViewMemory`、`src/client/list-actions.ts` 的 `leaveTransientViews`（经 `nav-actions.ts` 的 `selectNav` 调用） | `tests/nav-persistence.test.mjs` 38 条、`list-scroll.test.mjs` 16 条、`scroll-dom.test.mjs` 的 `R2-01` / `R2-02` 与「切作用域回列表」用例；真机三步 2026-11-21 复核通过（装载 / 日志 / 路由；行为面见下「没覆盖到的」） |
| 订阅源排序（R3） | 已落地 · **真机确认** | `src/feed-order.ts`（`deriveFeedOrder` / `reorderFeedOrder` / `withoutFeedOrder` / `orderedFeedEntries`）、端点 `reorderFeeds`、`config.json` 的可选 `feedOrder` | `tests/feed-order.test.mjs` 17 条、`feed-order-client.test.mjs` 5 条、`scroll-dom.test.mjs` 的订阅管理页 ↑↓ 5 条；真机三步 2026-11-21 复核通过（装载 / 日志 / 路由；行为面见下「没覆盖到的」） |
| 正文抓取失败回退（R4） | 已落地 · **真机确认** | `src/client/article-pane.tsx` 的 `bodyState` 判别式与 `paragraphBlocks`、`src/html-text.ts` 的 `paragraphsOf`、`src/shared.ts` 的 `hasBodyText` / `MIN_CONTENT_CHARS` | `tests/scroll-dom.test.mjs` 的「正文失败回退」7 条（够门槛 / 不到门槛 / 缺失 / 空串 / 重试打对条目 / 空 blocks / 偏好与空格滚动）、`article.test.mjs` 的 `paragraphsOf` 与 `hasBodyText` 边界；真机三步 2026-11-21 复核通过（装载 / 日志 / 路由；行为面见下「没覆盖到的」） |
| 正文内联语义（R5） | 已落地 · 隔离 smoke | `src/article.ts` 的内联解析（`parseInlineRuns` / `parseSegment` / `normalizeRuns`）、`src/article-text.ts` 的 `InlineRun` 与 `runsToText`、`src/client/article-pane.tsx` 的 `InlineRunsView` | `tests/article.test.mjs` 的「内联」族 16 条（五种 run / 相对与非法链接 / 嵌套取最外层 / 未知标签 / 相邻合并 / 不变量 / 归一化顺序 / 占位符 / 门槛）、`tests/scroll-dom.test.mjs` 的渲染 6 条、`tests/tools.test.mjs` 的 link 摊平；变异 `inline-*` 6 条各被抓住 |
| 正文表格块（R5） | 已落地 · 隔离 smoke | `src/article.ts` 的 `tableBlockOf` / `layOutRow` / `alignFieldOf`、`src/article-text.ts` 的 `tableToText`、`src/client/article-pane.tsx` 的 `TableBlockView` | `tests/article.test.mjs` 的表格 9 条（三种表头 / colspan / rowspan 占位 / 畸形行 / 超表尾 / align / figure 三形态）、`tests/retention.test.mjs` 与 `tests/store-sqlite.test.mjs` 的字符口径、`tests/search.test.mjs` 的表格命中、`tests/tools.test.mjs` 的 Markdown 表格、`tests/reading.test.mjs` 的时长；变异 `table-*` / `figure-*` / `chars-*` / `align-*` 各被抓住；**窄栏观感未做真人验收** |
| 一键翻译（R7） | 已落地 · **真机确认（2026-11-25）+ GUI 走查（2026-11-27）** | `src/translate.ts`（prompt / `maxTokensFor` / 60 s deadline / 流拼装 / 四类失败 / `resolveTranslateRoute` 与 `routeOfSessionDefault` 两层路由）、`src/translate-blocks.ts`（可翻块筛选 / `applyBatch` 编号对齐 / 12 块 ×2000 字符分批 / 单块三档 / 30000 上限）、`src/translate-copy.ts`（5 语言与文案）、端点 `translateBatch` / `translateInfo`、`src/client/translate-actions.ts`（串行编排 / 失败批重试 / 连败停止 / 中止继续 / 单任务）、`src/client/translate-entry.ts`（回包对齐 / 按块 model）、`src/client/translate-state.ts`（条目 / 两态共享状态）、`src/client/translate-toolbar.tsx`（工具栏控件）、`src/client/article-pane.tsx`（原文 / 对照两态与单枚切换 / 进度 / 重试入口 / 翻译中占位）、正文工具栏的裸语言下拉、`src/keys.ts` 的 `t` | `tests/translate-*.test.mjs` 12 个文件 101 条；全量 `npm test` **1380/1380**；全量变异 407/407 · 0 幸存（评审修复后实跑，3 workers；R7 15 条全 caught）；真机三步 2026-11-25（reload 前后 `[active]` / 当日日志 0 条「装载失败」/ 路由 401）；真模型三篇（短 265 字 1 批 5.2 s；中 1896 字 2 批 27.2 s，首批 truncated → 会话 effort 外溢修复后同批 A/B 9.8 s；长 8235 字 8 批 94.5 s 全过，`model=deepseek-v4.1-flash`）。**GUI 已验（2026-11-27）**：原文 / 对照、视口优先首批、确认框与进度条。**已知限制**：译文纯内存、刷新即丢；纯文本丢链接；表格 / 图片 alt 不翻。 |
| 图片折叠与灯箱（R6） | 已落地 · **真机确认 + GUI 走查（2026-11-27）** | `src/client/article-pane.tsx` 的图片三态 / 折叠 / 灯箱、`src/preferences.ts` 的 `expandImages`、`src/keys.ts` 的 `i` 键、`referrerPolicy` | `tests/image-fold.test.mjs` 15 条、`tests/scroll-dom.test.mjs` 的 R6 用例、`tests/keys.test.mjs`；R6 新增 15 条变异、全量复核 0 幸存；`gate.sh` 全绿；真机三步 2026-11-21。**GUI 已验（2026-11-27）**：640px 图片观感、长截图灯箱；**Referer 已实测（2026-11-27）**：system Chrome 下 `strict-origin-when-cross-origin` 跨源只发 origin，`no-referrer` 为空；真实图床抓包仍建议按需复核。 |
| 作者元数据与作者搜索（R12） | 已落地 · **真机确认（2026-11-22）+ GUI 走查（2026-11-27）** | `src/author.ts` 的 `normalizeAuthor`（唯一归一化实现，refresh / store 读侧 / 搜索 worker 三处共用）、`items.author` 列与 `src/storage/db.ts` 的四条升级路径（v1/v2/v3/v4 → v5）、`src/store-sqlite.ts` 的 `ITEM_SELECT` / `UPSERT_ITEM` / `toItemRecord` / `writeItem`、`src/refresh.ts` 的落库与机会式补全、`src/identity-repair.ts` 的 `mergeItemRecords`、`src/search-worker.ts` 的作者谓词与 `ItemView` 组装、`src/client/index.tsx` 的列表行、`src/client/article-pane.tsx` 的正文 header、`src/tools.ts` 的 `digestOf` 与 `rss_read_article` 的 `base` | `tests/migration-author.test.mjs` 9 条（四条升级路径各自「迁移前夹具真的没有 `author` 列」+ 旧行全 NULL + 其余列逐项相等、迁移幂等、升级后 `listItems()` / `item()` 不抛 `no such column`、索引集合与 v4 相同、v5 通过 `verify-backup`）、`tests/parse.test.mjs` 的四种格式与「无作者不编造」、`tests/domain.test.mjs` 的 `normalizeAuthor` 三条边界与 schema 空白拒绝、`tests/store-sqlite.test.mjs` 3 条（往返 / `ON CONFLICT` 覆写 / 读侧空串归一化）、`tests/refresh.test.mjs` 5 条（RSS 2.0 与 Atom 落库端到端 / 补上 / 不覆盖 / 304 不写 / 只一次 `updateItem`）、`tests/identity.test.mjs` 合并保留作者、`tests/search.test.mjs` 2 条（作者命中 + NULL 安全 + 读侧归一化）、`tests/scroll-dom.test.mjs` 4 条（跨源 / 单源 / 超长 `title` / 正文 header 文案）、`tests/tools.test.mjs` 3 条（摘要 / 工具描述 / 正文元数据）；**2026-11-22 真机：库 v4→v5、reload 前后 `[active]`、日志 0 条「装载失败」、路由 401、580 条 / 34 位作者 / 438 已读 / 3 星标未变**。**GUI 已验（2026-11-27）**：列表行 / 正文 header / 搜索观感可用。 |
| 阅读器内设置页（R11） | 已落地 · **真机验收可用（用户人工验收 2026-11-22）** | `src/settings-schema.ts`（四个可调键的范围唯一判据）、`src/storage/settings-file.ts`（settings.json 原子写 0600 / 读侧四类失败）、`src/settings-control.ts`（先落盘再改内存 / 恢复默认的删覆盖与写默认规则）、端点 `settings` / `saveSettings`、`src/client/settings-view.tsx` / `settings-actions.ts`（串行保存 / 逐项校验）、`src/client/confirm-dialog.tsx`（三处确认框共用） | `tests/settings-file.test.mjs`、`settings-endpoints.test.mjs`（含 A8 config.json 逐字节不变、A1 在途刷新不受新值影响）、`settings-page-dom.test.mjs`、`settings-agent-help.test.mjs`；变异 `settings-*` / `cleanup-预演真删` / `prefs-showUnread 类型` 各被抓住。全量变异 360/360 应用 · 0 幸存 · 恢复后基线仍绿。**已验**：真机三步 2026-11-22（`dev_reload_package` 前后 `[active]` / 当日日志 0 条「装载失败」/ `POST /rss-reader-api` 401）；用户人工验收可用。**已验（2026-11-27）**：真实 `settings.json` `-rw-------` / 600、目录 `drwx------` / 700；用户多轮真实重启后保持。**未验**：`<460px` 容器查询的实际堆叠观感。 |
| RSSHub Radar 发现（R8a） | 已落地 · 真机三步 + 真实实例验收（GUI 走查未做） | `src/rsshub.ts`（纯规则引擎：域名候选 / 桶 / 模板匹配 / 拼地址）、`src/radar.ts`（取规则 + 6h/60s 缓存 + `radarRulesUrl` / `isRadarRules` 单一判据）、`src/subscribe.ts` 的 Radar 支路、`settings.json` 的 `rsshubBase`（`parseRsshubBase` 唯一校验）、端点 `testRsshub`、设置页 RSSHub 分区、候选来源徽标 | `tests/rsshub.test.mjs` 30 条、`radar-discovery.test.mjs`、`radar-cache.test.mjs` 8 条、settings 三件套、`scroll-dom.test.mjs`；变异 `rsshub-*` 8 条全 caught，全量 368/368 · 0 幸存。**已验**：真机三步（reload 前后 `[active]` / 当日日志 0 条「装载失败」/ 路由 401）；真实实例（经代理）—— GitHub 页面 5 条 rsshub 候选且 `github/branches/DIYgod/RSSHub` 校验 `rss2`/14 条、B 站空间页出 `/bilibili/user/dynamic/2`、36kr 缺参跳过、私网实例被拒、未配置与同域第二次均零请求。**未验**：真实 GUI 走查（playwright 在本沙箱 target crashed）、「添加」未在真实订阅列表落一条、`settings.json` 真实重启保持 |
| RSSHub 路由表探索（R8b） | 已落地 · 真机三步 + 真实实例验收（GUI 走查未做） | `src/explore-catalog.ts`（投影 / 检索 / 游标 / 拼地址）、`src/explore-template.ts`（模板解析与 example 预填）、`src/explore-catalog-fetch.ts`（12h 实例键缓存）、端点 `exploreCatalog` / `exploreBuildUrl`、客户端 `view: 'explore'` | `tests/explore-*.test.mjs`、`scroll-dom` 探索用例；全量 1271/1271、变异 392/392 · 0 幸存；真机三步；真实实例 1589 站 / 3136 路由 / 24 分类，GitHub 端到端抓回 11 条。**未验**：GUI 观感、152 条多路径路由按 §4.2 跳过 |
| RSSHub 质量与稳定性（R15） | 已落地 · 真机三步 + 全量变异（GUI 观感未走查） | `src/rsshub-settings.ts`（实例池控制器：先落盘再改内存 / 迁移 / 0–5 上限）、`src/rsshub-source.ts`（来源唯一裁决）、`src/rsshub-failover.ts`（候选顺序 / 冷却 / 失败摘要 / 12s×2 ≤ 20s 预算）、`src/rsshub-prefs.ts`（hiddenNamespaces 归一化 + hideNsfw 默认 + 实例上限的单份判据）、`src/weekly-tests.ts`（官方周测 7 天缓存 + 可跑谓词）、`src/source-pack.ts` + `src/curated-seed.ts`（79 条种子）、`src/probe.ts`（试读 15s / 10 分钟缓存 / 私网拒绝）、`src/feed/candidate-check.ts`（订阅校验与试读共用一份判定）、`src/explore-catalog.ts` 的 `requireConfig` 三态与过滤栅栏、端点 `rsshubSettings` / `saveRsshubSettings` / `sourcePack` / `saveSourcePack` / `probeFeeds`（37 → 42）、`config.json` 的 `rsshub` 与 `curatedSources` | `tests/rsshub-*.test.mjs`、`weekly-tests.test.mjs`、`probe-feeds.test.mjs`、`source-pack*.test.mjs`、`explore-hide-failure.test.mjs`；全量 **1528/1528**、变异 **428/428 · 0 幸存**；真机三步（reload 前后 `[active]` / 当日日志 0 条「装载失败」/ 路由 401）。**未验**：GUI 观感走查。**已知遗留**：冷却表进程内（重启清零）；6 项 P3 的处置见 `.scratch/optimization-backlog/draft.md` §4b 与 `.scratch/endpoints-split/`（其中 F6 试读失败缓存 / F7 探活 title 已于 2026-11-28 修掉） |
| 列表「今天到此为止」分界线（FR-01） | 已落地 · 隔离 smoke（GUI 走查未做） | `src/today-divider.ts` 的 `todayDividerIndexOf`（唯一判据：按排序键 `recency` 判、边界严格落在列表内部）、`src/client/index.tsx` 的档位门与 `role="separator"` 分界行、`src/display-window.ts` 的 `startOfLocalDay`（日界仍只由它裁决） | `tests/today-divider.test.mjs` 8 条（`>=` 边界 / 全今天 / 今天空 / 空列表 / 无日期按 fetchedAt 归属 / 日界来自裁决者）、`tests/scroll-dom.test.mjs` 6 条（位置与无条数文案 / 不是列表行且 j 跨过它 / 全今天不画 / 今天空不画 / 非全部档不画 / 搜索态不画）；变异 `today-divider-*` / `client-分界线*` 5 条各被抓住。**未验**：窄栏折行观感、跨零点后的移动（不重渲染不移动，与相对时间同一行为） |
| 归档页回溯（R9） | 已落地 · 真机三步 + 真实站点（库快照）+ GUI 走查（2026-11-27） | `src/history.ts`（链接抽取 / 形态过滤 / 候选选择）、`src/article-date.ts`（五级日期来源）、`src/backfill.ts`（编排 / headroom / 300ms / 120s / 入库）、`src/duplicates.ts` 的 `sameArticleKeyOf`、端点 `backfillHistory`、`src/client/feeds-view.tsx` 行内表单 | `tests/history.test.mjs` 15 条、`tests/backfill.test.mjs`、`backfill-endpoint.test.mjs`、`backfill-dom.test.mjs`；全量 **1191/1191**；变异 `history-*` 9 条全部 caught，全量变异 **378/378 应用 · 0 幸存 · 恢复后基线仍绿**。**已验**：真机三步（reload 前后 `[active]` / 当日日志 0 条「装载失败」/ 路由 401）；真实站点（经本机代理，用构建产物对真实库快照，665 条）—— 阮一峰月份页抓回 8 篇（日期来自 `abbr.published`，正文缓存 rev 5）、云风月份页抓回 2 篇（日期来自可见文本）、重复执行 0 篇、`limit=3` 时 `remaining=5`。**GUI 已验（2026-11-27）**；**未验**：未写用户实时库、`meta article:published_time` 与 URL 完整日期两级无真实站点样本 |
| 订阅源范围分页（R14） | 已落地 · 真机 + GUI 走查（2026-11-27）（真实库快照） | `src/item-page.ts` 的 `PageScope` 源态与 `feed:<id>` 栅栏、`src/endpoint-payloads.ts` 的 `feedId` 与互斥判据、`src/endpoints.ts` 的 `overviewScopeOf`、`src/client/list-actions.ts` 的 `load` / `loadMore`、`src/client/nav-actions.ts` 的 `scopeChanged`、`src/client/list-actions.ts` 的恢复重取 | `tests/overview-paging.test.mjs`（源页分页 / 跨源游标失配 / 未知源）、`tests/nav-selection.test.mjs`（选源发 `feedId` / 续页带 `feedId` / 恢复后按范围重取）、`tests/nav-persistence.test.mjs`（未知 feedId 不许发出源请求）、`tests/endpoint-payloads.test.mjs`；全量 **1197/1197**；变异 **381/381 应用 · 0 幸存**（`paging-源范围不落到查询` / `client-选源不重取` 均 caught）；真实库快照（648 条）源页 27 条、`nextCursor` 缺省。**GUI 已验（2026-11-27）**：源页点击与观感。 |
| 本地备份与恢复（F09） | 已落地 · **真机确认（取快照 + 校验，2026-11-22）** | `docs/ops/backup-restore.md`、`scripts/verify-backup.mjs` | `tests/backup-verify.test.mjs` 9 条；真库副本演练（M5 04 轮）；R12 升级前在真实库上取过快照并通过 `verify-backup`（`~/rss-backup-2026-11-22/`）；**真灾难恢复未演练** |
| 可复现构建（F09） | 已落地 · 隔离 smoke | `scripts/build.sh`、`dsh-version.json`、`scripts/gate.sh` | `docs/ops/build-reproducibility.md` 的干净目录退出码表 |
| CI 分层（F09） | **待开工**（L1 已拍板做，2026-11-28） | `docs/ops/build-reproducibility.md` §7.2 | 未接入任何 CI 服务；L1 已由 `scripts/gate.sh` 覆盖本地；Actions workflow 排在 `docs/PLAN.md` 阶段 2（前置决策：DSH 版本策略） |
| 宿主定期同步（F06 调度） | **已跳过** | — | M4 03 票：用户 2026-11-13 决定不做 |

## 没覆盖到的（别把隔离烟测写成生产部署）

- **宿主组合**：全部验证都发生在同一台机器 —— macOS + Node v26.13.0；DSH 宿主随轮次演进（R3 轮为 `0.2.2-rc.5`，
  见根目录 `dsh-version.json` 的 `tested`）。其他操作系统、其他 dsh 版本线、没有 nvm 全局 tsc 的环境**都没验过**。
- **真实语料**：中文源的大样本实测在 M1 之前做过（`docs/misc/zh-rss-feeds.md`，近 200 个源、按插件 UA 复测），
  M2–M5 的新功能**没有重跑**那批源。新功能里的「跨源重复」在真库上也没有命中样本（582 条里跨源同链接的数量未统计）。
- **浏览器观感**：主题对比度、窄窗口折行、长文 + 懒加载图片时的进度恢复跳动 —— 只有结构保证，没有真人验收。
- **大库**：10 万条量级的搜索、分页、`VACUUM INTO`、`link_key IN (…)` 时延，本机只有 ≤ 600 条的真实数据和合成夹具。
  R1 的显示窗索引计划与耗时预算是在**合成 10 万行**上钉的（`tests/perf/overview-scale.test.mjs`），真实大库未验。
- **R1–R4 的真机验收口径**：三步（reload / 日志 / 401）证明**插件装载与路由活着**，不等于每条行为都在真人手里走过一遍。
  R2 的列表滚动恢复、R1 的窄面板控件紧凑度仍只有 jsdom 结构保证（`docs/pitfalls.md` §2.2）。
- **Atom 的 feed 级 `<author>` 不回落（R12 的已知边界）**：解析只读 `entry.author[0].name`，只在 `<feed>` 上声明
  作者的源（Jekyll 一类生成器）**本期所有条目都没有作者**。这是有意不做——feed 级署名对同一源所有条目同值，
  对「区分同一个源里的不同作者」零增益，还可能给多作者博客一个不符的署名（见 ADR-0009「已知边界」）。
  不是待修 bug；要做需单独立项。
- **R12 的 GUI 走查已由用户完成（2026-11-27）**：真机三步、真实库副本迁移与工具面（`rss_search` / `rss_read_article` 带 author）均已实测；列表行 / 正文 header / 搜索观感可用。
  真机快照留在 `~/rss-backup-2026-11-22/`（v4，回滚用，别删）。

## 发布前要做的事（2026-11-27 状态）

- [x] 1. `bash scripts/gate.sh`（L1：build → build:client → typecheck → test）全绿 —— R1 05 票终检实测（L1 全过、`npm test` 806/806、`npm run test:perf` 11/11）；2026-11-21 复跑 `npm test` **806/806**；**R12 终检（2026-11-22）：build / build:client / typecheck 通过、`npm test` 983/983（0 skipped）**；
- [x] 2. `npm run mutation -- --workers 1` 全量跑完 —— R1 05 票终检实测：应用 **272/272**、0 幸存、恢复后基线仍绿；**R12 终检（2026-11-22，`--workers 2`）：应用 342/342、0 幸存、恢复后基线仍绿**；
- [x] 3. 真机三步：`dev_reload_package` 前后 `[active]` → 当天日志 0 条「装载失败」→ 路由 401（2026-11-21 复核：日志 `reader-2026-11-20.log` 的「装载失败」计数 0、`POST /rss-reader-api` 返回 401、插件条目 `[active]`）；
- [x] 4. 备份演练：按 `docs/ops/backup-restore.md` §3/§4 取一份快照并校验 —— **R12 票 08 兑现（2026-11-22）**：
      快照 `~/rss-backup-2026-11-22/`（0700/0600，`verify-backup` 退出码 0，v4、580 条 / 7 源）；
      副本演练通过后才 reload（库 v4→v5、行数与已读/星标计数不变、`integrity_check=ok`）；
      演练记录 `.scratch/r12-author/migration-rehearsal.md`。**快照保留作回滚点，别删**；
- [x] 5. 版本号与 `CHANGELOG.md` 一致 —— `package.json` **0.3.0**，`CHANGELOG.md` 已建立 **0.3.0 — 2026-11-27** 小节，R1–R7 等未发布条目归入该版本；
- [ ] 6. **发布动作另行授权** —— `main` 未 push（本地 `704a085` 领先 `origin/main` 1 个提交）；`v0.3.0` tag 已在远端（`a73635f`，含 R1–R7 等）；R15 + FR-01 已合入 main 但未发版（发版排期见 `docs/PLAN.md` 阶段 3）；npm publish 未做（本插件 `private: true`）。
- [x] 7. R7 终检（2026-11-27）：`bash scripts/gate.sh` L1 全过（build / build:client / typecheck / test **1380/1380**）；全量变异 `407/407 · 0 幸存 · 恢复后基线绿`；`dev_reload_package` 前后 `[active]`、当日日志「装载失败」0 条、路由 401。
- [x] 8. R15 遗留小修终检（2026-11-28）：`bash scripts/gate.sh` L1 全过（build / build:client / typecheck / test **1529/1529**）；全量变异 `--workers 1` **430/430 应用 · 0 幸存 · 恢复后基线绿**；`dev_reload_package` 前后 `[active]`、`reader-2026-11-28.log`「装载失败」0 条、`POST /rss-reader-api` 401。**本轮只动了 `probe.ts` 的缓存分支与一处 `title` 文案，GUI 行为面未走查。**


## 版本账目与已知不一致

> 只记「发到哪一步」与「哪里的数字对不上」。已拍板的**决定**看 `docs/adr/`（有独立论证的）与各 `.scratch/<slug>/spec.md` 的 D 系列；不要在这里再列一遍决策清单。

- **v0.1.0 / v0.2.0**：`v0.2.0` tag 在 `516a79b`（2026-11-22），该 tag 的 `package.json` 仍是 `0.1.0`。历史 tag 内容不可改写，仅记录。
- **v0.3.0**：`package.json` 已抬到 `0.3.0`，`CHANGELOG.md` 有 `0.3.0 — 2026-11-27` 小节；annotated tag `v0.3.0` 在 `a73635f`，**已推送到远端**（`ls-remote` 实测 2026-11-29）。含 R1–R7、R8a/R8b、R9、R11、R12、R14。
- **R9 / R14**：评审修复 `e317e73` 与 `6153927` 已合入 `main` `a59baf4`，随 `0.3.0` 发布。真机与真实站点证据在 `.scratch/r9-archive/issues/04-real-device.md` 与 `.scratch/r14-feed-scope/issues/01-feed-scope.md`。
- **R15**：已合入 `main`（`d945430`，2026-11-28），`CHANGELOG.md` 记在「未发布」段；`package.json` 仍是 `0.3.0`，**未打 tag**。
- **FR-01**：已合入 `main`（`704a085`，2026-11-29），`CHANGELOG.md` 记在「未发布」段；未发版、未 push。
- **已知不一致**：① v0.2.0 tag 的 `package.json` 仍是 `0.1.0`（历史 tag 不可改写，仅记录）；② `v0.3.0` tag 已推远端，但远端 `main` 已越过它 53 个提交、且本地 `main` 又领先远端 1 个提交（FR-01 未 push）。其余文档面（`CHANGELOG.md` / 本文件 / 各 spec 头部状态）已逐轮校正。
