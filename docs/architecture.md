# 架构：承重结构、失效面与改动落点
> 读者：第一次接手本仓库的工程师、改代码前要判断影响面的 agent。基线 `0.4.0`（`5bfd165`）+ DSH checkout `0.3.0-rc.5`。标记：**实测**＝本轮命令输出；**源码核对**＝`file:symbol`；**假设**＝未验证。词的定义见 [GLOSSARY](../GLOSSARY.md)，踩坑见 [pitfalls](pitfalls.md)，能力状态见 [feature-status](feature-status.md)，决定理由见 [adr/](adr/)。

- **承重决定① 自持存储 + 两份介质**：条目与读态在 `rss.db`（`node:sqlite`），订阅真相在 `config.json`；库内**没有 feeds 表**，两介质之间没有共同事务——所有写路径的形态都由这条决定（§5.1）。
- **承重决定② 一条判据只有一个裁决者，声明集中**：端点名字（`src/shared.ts:ENDPOINT_NAMES`）、入参（`src/endpoint-payloads.ts`）、双向线契约（`src/endpoint-contract.ts`）、分页（`src/item-page.ts:buildItemPage`）、未读（`src/unread.ts:accountOf`）各一个 owner；违反即编译错误或单测红，不是运行期漂移（§3）。
- **承重决定③ 宿主接线同步、客户端只读投影**：`apply` 必须在同步段登记完全部 `ctx.effect`，异步全在 `lifecycle.start()` 里；浏览器半不碰存储、不直连外网，唯一通道是 `POST /rss-reader-api`（§1、§4）。
- **最大风险① 跨介质写没有回滚**：退订/导入最坏留下「看不见的孤儿条目」，只能靠装载期报告，不能自动修（§4.4、§6）。
- **最大风险② `lib/` 不进版本控制**（`.gitignore` 第 2 行）而测试跑 `lib/` 产物：改 `src` 不 build 就是在测旧代码；仓库里无法 diff as-built（§1、§8）。
- **最大风险③ 验证面只有一台机器、一个宿主版本**：`refreshConcurrency` 未真机实测（`src/config.ts:Config` 自述）、10 万行性能来自合成夹具、热重载类故障测试覆盖不到（见「未解问题与假设」）。

## 1 运行形态：两个进程边界、三份真相、三种视角

**判断：运行时只有两个边界——浏览器里的投影与宿主进程里的真相；跨边界唯一通道是一条同源 HTTP 路由，跨介质的一致性没有任何事务保护。**

```text
浏览器（Web GUI 页面）                              宿主进程（cordis 插件）
┌───────────────────────────────────────────┐      ┌────────────────────────────────────────────────┐
│ sidebar.panellist(id=面板 key)             │      │ src/index.ts apply（同步）：Config → 3 控制面    │
│ main(PANEL_ID) / sidebar.toggle.badge(-1)  │      │  ├ lifecycle：开库→守卫→种子→身份修复→启动刷新   │
│ React 视图 ← useReaderStore                │      │  ├ dispatch：43 端点 → handler → 合并未读账      │
│ createReaderStore：1 份 ReaderState         │      │  ├ search：worker_threads + 只读连接            │
│ + 11 个动作工厂（写入权限按 4 域登记）        │      │  ├ tools：4 个模型工具（写工具逐次 ask）         │
└──────────────────┬────────────────────────┘      │  └ settings/pack：先落盘再改内存                │
                   │ POST /rss-reader-api            │  数据面 rss.db / config.json / settings.json    │
                   │ {endpoint,payload} → RpcResult  │  出网面 fetchFeed / fetchArticle              │
                   ▼ 401/403 由 WebServer 路由 auth 裁决 └────────────────────────────────────────────────┘
```

| 视角 | 事实（本轮证据） |
|---|---|
| as-written | 123 个 `src/**/*.ts(x)`、34,132 行；非 client 84 个模块 + `src/client/**` 39 个（`find` + `wc` 实测） |
| as-built | `tsc`（host，无 DOM）与 `tsdown`（client，单文件 CJS）产出 `lib/`；`lib/client.js` 658,263 B、gzip -9 后 191,585 B；`lib/` 被 `.gitignore` 忽略，**仓库里没有 as-built**（实测） |
| as-run | 注入器显示 `[active] … [injected]`；真实库 `user_version=5`、7 源 / 681 条目；未认证 `POST` 回 **401**（实测） |

- 三种执行体：宿主主线程（同步 `node:sqlite`）、搜索 worker（只读连接 + `SharedArrayBuffer` 取消标志，`src/search-worker.ts`）、浏览器渲染线程。
- 出网只在宿主：`src/feed/fetch.ts:fetchFeed`（协议白名单 + 私网拦截 + 每跳重定向复核）与 `src/article.ts:fetchArticle`；浏览器没有第二条出网路径。
- 存储：4 个文件都在 `<dshHome>/storages/rss-reader/`，root 由官方 `resolveDshHome` 解析（`src/storage/paths.ts:storageRoot`），目录 0700。不打开任何 DSH 存储域。
- as-built 的三个坑：`tsc` 的 `exclude` 含 `src/client`，所以往 `src/client/` 放新文件再 `npm run build` 会**静默不产出**（只有 tsdown 打包单文件）；`scripts/build.sh` 现已清理陈旧 `lib/` 条目（保留 `lib/client.js`/`.map`）与过期 `node_modules/@deepseek-ai` 软链，并从 checkout 同时链入 `node_modules/.bin/tsdown` 与 `node_modules/.bin/tsc`；干净目录仍需先跑 `npm run build` 再跑 `npm run build:client`（`docs/ops/build-reproducibility.md`）。
- 版本闸：`scripts/build.sh` 读 `dsh-version.json`，checkout 大版本线不同直接拒绝构建，rc 号不同只告警。本机 checkout 是 `0.3.0-rc.5`，与 `tested` 逐字相同（实测）。

## 2 依赖与分层：值导入是 DAG，两处环都是 type-only

**判断：按「值导入」看依赖图是一张 DAG（0 环）；原 `src/folders.ts` 对适配器类型的回边已消除，现存 SCC 仅剩 `src/client/store.ts` ↔ 11 个 `*-actions.ts` 的 `import type` 回边（编译后消失）。**

```text
   src/index.ts（接线，唯一碰 ctx）          src/client/index.tsx（座位 + 1 份 store）
            │                                          │
            ▼                                          ▼
   lifecycle / refresh / endpoints /          createReaderStore + 11 个动作工厂
   search / tools / settings-control            （写入权限按 4 域：列表/搜索/订阅/标签）
            │                                          │
            ▼                                          ▼
   ┌──────────────────────────────────────────────────────────┐
   │ 契约与领域：shared / endpoint-* / domain / store / unread │◄── 20 个共享纯模块（零 node:*）
   │ / item-page / display-window / retention / preferences   │
   └───────────────────────────┬──────────────────────────────┘
                               ▼
   适配器：store-sqlite / memory-store / storage/* / feed/* / article / subscribe
   type-only 回边（编译后消失，但编辑器里是多出来的耦合）：
       11 个 *-actions.ts ⇠ src/client/store.ts（动作知道 store 类型）
```

| 事实 | 实测 | 性质 |
|---|---|---|
| 123 文件（含新增 `src/html-scan.ts`）；值导入环 **0** | 独立解析脚本与 `check-architecture-doc.mjs` | 健康 |
| SCC①：`src/client/store.ts` ↔ 11 个 `*-actions.ts` | actions 只 `import type` store，store 在运行时 import 工厂 | type-only 回边，允许 |
| SCC②：`src/folders.ts` ↔ `src/storage/config-file.ts` | 已消除：`folders` 仅定义最小结构接口 `FolderConfigSlice`，不再 `import type` 存储适配器 | 已偿还 |
| client 图可达的 20 个根模块零 `node:*` / React | 传递闭包扫描，违规 0 | 承重不变量（见下） |
| 20 个根模块 import `node:*`（35 条边） | `article.ts` / `item-page.ts` / `lifecycle.ts` / `store-sqlite.ts` … | **不是**给 client 的 |

「`src/` 根模块都是纯函数」是错的：`tsc` 编译全部，`tsdown` 只从 `src/client/index.tsx` 入口打可达图。真正的判据是**可达性**——被 client 图引用到的 20 个模块必须零 `node:*`（`src/article-text.ts` 因此从 `article.ts` 拆出）。执法在 `tests/client-bundle.test.mjs` 的 deny-all `require` 桩：除 `react` / `react/jsx-runtime` 外一律抛 `未预期的外部依赖`，`grep -o 'require("node:[^"]*")' lib/client.js` 无输出（实测）。

允许的边：`接线 → 编排 → 契约/领域 → 适配器实现契约`；展示层只经 `ReaderStore.rpc` 取数。反向 import（领域读 `config.json`、端点碰 `ctx`）是结构缺陷，不是顺手。

「共享纯函数」有两条**独立**约束，别混：① 浏览器能不能跑（零 `node:*`，判据是 client 图可达性）；② 单测能不能直接 import（必须放 `src/` 根，因为 `tsc` 的 `exclude` 含 `src/client`，那里不会有 `lib/client/<name>.js`）。把函数放进 `src/client/` 会满足①、悄悄违反②：`npm run build` 一声不吭，`node --test` 报 `ERR_MODULE_NOT_FOUND`。

## 3 承重不变量：谁裁决、谁执法、违反了用户看到什么

**判断：这张表里每一条都有可执行的判据；表外的「约定」都只是注释，改之前先补判据。**

| 不变量 | 唯一裁决者 | 执法测试 | 变异条目 | 违反后用户看到 | 已知缺口 |
|---|---|---|---|---|---|
| 条目身份稳定（源换 guid 写法也不分叉） | `src/feed/item-id.ts:resolveItemIds` + `itemIdCandidates` | `tests/identity.test.mjs` | `item-id-认回身份要有旁证` / `item-id-退级不得再用源 id` | 同一篇文章出现两条，未读虚高 | 认回要求时间或标题旁证；无旁证只在去重窗口内放行 |
| 退订一次变更 | `src/store.ts:deleteSubscription` | `tests/store-contract.test.mjs` + `tests/store-sqlite.test.mjs` | `store-退订不删条目` / `store-退订不删游标` / `store-退订失败不写回订阅` | 星标与已读永久丢失，下轮刷新当新条目写回 | 跨介质无回滚，最坏留孤儿（只报告不删） |
| 未读判据单一 | `src/unread.ts:isUnread` / `countUnreadPerFeed` / `accountOf`；SQL 是第二实现 | `tests/store-sqlite.test.mjs`（逐键对账）+ `tests/unread-accounting.test.mjs` | `unreadPerFeed-SQL 判据反过来` / `endpoints-perFeedUnread 键域铺 0` / `client-每源账目整体重算` | 左栏角标与列表不一致，顶栏守恒式破 | 两处实现（JS 与 SQL）必须同步改 |
| 一页条目（排序、续页、栅栏、孤儿） | `src/item-page.ts:buildItemPage` / `afterCursor` / `encodePageCursor` | `tests/item-page.test.mjs` + `tests/overview-paging.test.mjs` | `page-孤儿行照发（不按源集合过滤）` / `paging-续页谓词的 id 方向写反` | 重复行、漏行、跨范围翻页 | 游标失配只回 `bad-request`，不会自动回第一页 |
| 显示窗按发布时间与读者本地日 | `src/display-window.ts:displayWindowBoundsOf` / `inDisplayWindow` | `tests/display-window.test.mjs` + `tests/time-window-endpoints.test.mjs` | `显示窗-账目忽略窗口` / `显示窗-日界用毫秒减法` | 没有发布日期的老文章被算成「今天」 | 日界用读者本地时区，宿主不重算 |
| 清理判据（星标永不自动删） | `src/retention.ts:selectCleanup`；SQL 只做成本筛选 | `tests/retention.test.mjs` | `retention-星标保护` / `cleanup-端点不复跑判据` | 星标条目被删，且不可恢复 | 候选集与判定集必须分开取 |
| 正文 `text` 是 `runs` 的投影 | `src/article-text.ts` + `src/article-text.ts:ArticleBlock` | `tests/article.test.mjs` | `inline-text 仍走 htmlToText` | 正文里看得见链接，搜不到那个词 | 新增块类型必须同时定义投影 |
| 正文缓存版本 | `src/article.ts:EXTRACTOR_REVISION` / `contentVersionOf` | `tests/reading-progress.test.mjs` | `endpoint-旧修订号缓存当命中` | 升级后仍看到旧块；进度错位 | 版本变化即视为没读过 |
| 并发写合并，不用旧快照整体写回 | `src/store.ts:updateItem` | `tests/article-markread-race.test.mjs` | `article-用旧快照整体写回覆盖并发写入` / `store-updateItem 抹掉并发已读态` | 点开文章后未读又变回未读 | 只覆盖已知四处写入点 |
| apply 同步登记全部 effect | `src/index.ts:apply` | `tests/apply-sync.test.mjs` | 无变异条目（判据是调用顺序，变异不改行为） | 热重载时插件静默不可用（fiber 已 dispose） | 只在假 ctx 上验证 |
| 端点表完整 | `src/endpoint-contract.ts:EndpointReplies` + `EndpointPayloads` + `EndpointTable` | `tests/endpoint-registry.test.mjs` | `endpoint-表漏掉一个端点` | 不会发生：编译不过 | — |
| schema 版本闸 | `src/storage/db.ts:SCHEMA_VERSION` / `UPGRADABLE_VERSIONS` | `tests/storage-skeleton.test.mjs` + `tests/migration-author.test.mjs` | `storage-版本闸把好库一起拒了` | 拒绝打开（可用性损失），但不会丢数据 | 回滚只能从备份恢复 |
| 设置写盘先于内存 | `src/settings-control.ts` + `src/storage/settings-file.ts` | `tests/settings-file.test.mjs` + `tests/settings-endpoints.test.mjs` | `settings-写盘与内存顺序` | 保存失败但界面显示已保存 | 三个控制面各有一份同样纪律 |
| 端点入参只解析一次 | `src/endpoint-spec.ts:defineEndpoint`（`payload` 必填） | `tests/endpoint-payloads.test.mjs` | `endpoint-入参解析失败被忽略` / `payload-itemId 空串放行` | 缺字段被当成空串，静默写坏数据 | 业务判定仍留在 handler（读 store 的不能进声明） |
| client bundle 依赖白名单 | `tests/client-bundle.test.mjs` 的 deny-all `require` 桩 | 同左 | 无直接变异条目（等价守护：白名单副作用） | 浏览器里 `require` 不存在 ⇒ 整个面板白屏 | 不是显式断言；错误文案指向「外部依赖」，排障易看错方向 |

这张表里最容易被误读的是**「一份判据两种写法」**：`isUnread` 是记录侧（`readAt === undefined`），SQL 侧是 `read_at IS NULL`；`recencyOf` 是 JS 的 `COALESCE`，SQL 侧是生成列。它们不是两个口径，而是同一判据在两种执行环境里的实现——对账由 `tests/store-sqlite.test.mjs` 的「同一夹具逐键相等」钉住，改判据必须两处同改。**新增第三种写法（比如让 client 也算一遍未读）就是事故的种子**：`client-每源账目整体重算` 这条变异守的就是它。守恒式的具体形式：`today + earlier + noDate` ＝ 按 feeds 键域收窄后的 `read_at IS NULL` 总数 ＝ `perFeedUnread` 各项之和；`accountFrame`（显示窗 + 今天起点）由 `defineEndpoint` 解析同一份 payload 产出，dispatch 与 handler 共用。

## 4 关键流程：正常路径之外的那一半

**判断：每个流程都有一条「失败但用户可继续」的路径被显式设计过；没有这条路径的流程，就是下一次事故。**

### 4.1 打开一页（`overview`）
`defineEndpoint` 解析 payload 一次 → handler 解析范围（要读 store 的判定留在这里）→ `buildItemPage`：`listRecent(pageSize+1)` → 按 `knownFeedIds` 剔孤儿 → 凑不满放大 ×2 重取 → 由「是否还有下一行」合成 `nextCursor` → `ItemView` 投影 + `tagIdsForItems` 批量补标签 → `accountOf` 用**同一份** `accountFrame` 算未读账。
失败路径：游标失配（范围/窗口变了）回 `bad-request`，**不**静默从第一页开始；`ready()` 未就绪回 `not-ready`。

### 4.2 刷新：三个入口、一条路径、一个在飞
| 入口 | 选源 | 节流 |
|---|---|---|
| 装载 `refreshOnStart` | 轮转：最久没被**尝试**过的 K 个（`src/refresh.ts:selectStalestFeeds`，默认 20） | 无（`force`） |
| 顶栏 / 面板挂载 `refresh` | 同上 | `minRefreshIntervalMs`（默认 10 min）；`force` 只绕节流，不绕轮转 |
| 单源 `refreshNow({feedId})` | 只该源 | 每源 30 s（`src/shared.ts:FEED_REFRESH_COOLDOWN_MS`），**不盖** `lastCompletedAt` |

同一时刻只有一轮在飞：后来的请求并入 `inFlight` 回 `outcome:'in-flight'`。单源失败只写 `lastFailure` / `failureCount`，其余源照常；`lastAttemptedAt` 失败也算尝试（否则失败的源永远排最前，轮转退化成死循环）。RSSHub 源另有失败切换：每轮最多 2 个实例、单实例 12 s、总预算 20 s，切换预算取整后喂 `AbortSignal.timeout`（`src/rsshub-failover.ts`）。

### 4.3 正文与进度
命中 `texts` 且 `revision === EXTRACTOR_REVISION` ⇒ 直接回缓存；否则抓原站页（`articleCooldownMs` / `articleMaxBytes` 限制）→ `extractArticle` → 存块。进度按 `(itemId, contentVersion)` 存 0..1；版本变了就当没读过（`src/store-sqlite.ts:readingProgress`）。

### 4.4 两条写路径的最坏形态
- **退订**：`deleteSubscription` 先写 `config.json`，再在一个事务里删 `items` / `cursors`（子表级联）。最坏 = 写失败后留下看不见的孤儿；反过来（先删库后写 config）则是用户可见的数据丢失。孤儿由装载期 `GROUP BY feed_id` 报告进当天日志（用户界面看不到），**只报告不删**；用同一 URL 重新订阅会得到同一个 `feedId`（`normalizeFeedUrl` 是 add/OPML/refresh 共用的键函数），孤儿条目会被重新「认领」并计入该源。
- **保存设置**：校验白名单 → 原子写（同目录临时文件 → `wx` + 0600 → 写 → `fsync` → `rename`）→ 成功后才改内存；失败回错误，内存不动。`rsshubSettings` / `sourcePack` 同一套。

### 4.5 客户端六个写动作：乐观 → RPC → 覆盖 / 回滚
六个动作（`markRead` / `markAllRead` / `undoMarkAll` / `toggleStar` / `toggleKeepUnread` / `toggleRead`）共用一条管线（`src/client/account-mirror.ts`）：按下时乐观改 `ReaderState` 与账目 → `callRpc` → 成功用回包的 `unread` / `perFeedUnread` **整份覆盖**（客户端不从 `items` 派生账目——截断视图当真相会产生幽灵未读）→ 失败用**按下时刻的快照**回滚（不是反向增量：`Math.max(0, n-1)` 夹取过 0 的减量用 `+1` 还原不回来）。
并发失败路径的已知缺口（源码核对，未实测复现）：两个动作在飞、触碰同一条目、先失败者回滚会盖掉后者的乐观态；账目靠任一成功回包自愈，条目字段（`readAt` / `starred` / `keptUnread`）要等下一次 `overview` 才与宿主一致。undo 条带身份 CAS，是唯一的例外。

### 4.6 搜索与翻译：两条带取消的路径
- **搜索**：客户端 `submitSearch` → `searchItems` 端点 → worker 只读连接逐词子串匹配 → `SearchPage` + 栅栏游标（`src/cursor-fence.ts`）。取消有两条：响应关闭触发 `AbortController`；worker 内的同步 SQLite 查询收不到消息，所以另用 `SharedArrayBuffer` 标志位，查询循环里 `Atomics.load` 自查（`src/search-worker.ts`）。搜索不联网、不标读。
- **翻译**：客户端串行编排，一次只有一批在飞；宿主按批调模型，`TRANSLATE_DEADLINE_MS = 60_000`，超时 `AbortController.abort()` 并把失败原因回给客户端；译文只存在客户端内存（按 `itemId:contentVersion:target`），刷新或重载即消失。`ctx.get('llm')` **每次请求现取**，所以用户后配模型能自愈。

## 5 数据与演进

**判断：订阅真相不在 SQLite 里——库内没有 feeds 表，`config.json` 是唯一可备份副本；因此「删订阅」在库层没有任何级联可依赖。**

### 5.1 四份落盘文件
| 文件 | 内容 | 谁的真相 | 失败形态 |
|---|---|---|---|
| `rss.db` | 条目、正文缓存、游标、标签、阅读进度 | 条目与用户状态 | 版本不认识 ⇒ 拒绝打开（不降级、不重建） |
| `config.json` | `feeds` / `folders` / `feedOrder` / `rsshub` / `curatedSources` / `viewPreferences` | **订阅** | 读不出 ⇒ 响亮失败；有库无订阅 ⇒ 装载守卫抛错 |
| `settings.json` | 设置页可调参数的稀疏覆盖（只存改过的键，0600） | 可调参数覆盖层 | 内容坏 ⇒ 隔离成 `.corrupt-<时间戳>`；读失败（EACCES 等）⇒ `unreadable`、不隔离，用继承值继续 |
| `reader-YYYY-MM-DD.log` | 刷新与装载日志（UTC 日期，保留 14 天） | 诊断面 | 写不了不影响装载 |

`src/config.ts:Config` **不是** `config.json`：前者是宿主注入的插件配置（注入器写死 `{}`，基本只吃默认值），后者是用户的订阅真相。同名不同职责。

### 5.2 schema 版本矩阵（`PRAGMA user_version`）
| 版本 | 加了什么 | 升级动作 |
|---|---|---|
| v1 | `items` / `texts` / `cursors` | 基线（`assertV1Schema` 校验三表真的在） |
| v2 | `tags` / `item_tags` | 只加表 |
| v3 | `reading_progress` | 只加表 |
| v4 | `items.link_key` + `i3` 索引 | 加列 + **回填**（`linkKeyOf`，解析不出写 `''`） |
| v5 | `items.author` | 只加列、**不回填**（猜出来的作者比没有更坏；刷新时机会式补全） |

四条升级路径互斥且只加表/列，DDL 与回填同一事务盖章；不认识的版本**拒绝打开**。回滚路径只有一条：从备份恢复 `rss.db`（升过 v5 的库旧版打不开）。`scripts/verify-backup.mjs` 是恢复前的只读校验器（`integrity_check`、版本区间、订阅非空）。

### 5.3 真实库实测（只读打开）
`user_version=5`、`journal_mode=wal`；`items` 681 / `texts` 103 / `cursors` 7 / `tags` 4 / `item_tags` 1 / `reading_progress` 74；索引 `i1(feed_id, recency DESC)`、`i2(recency DESC, id ASC)`、`i3(link_key)`、`item_tags_by_tag`。`items.recency` 是 **VIRTUAL 生成列** `COALESCE(published_at, fetched_at)`；`link_key` 是普通列（写路径维护），不是生成列。

| 查询 | EXPLAIN QUERY PLAN（实测） |
|---|---|
| 首页 `listRecent` 无范围 | `SCAN i USING INDEX i2` + `SEARCH t USING INDEX sqlite_autoindex_texts_1 (item_id=?)` |
| 续页 keyset（OR 形式） | `SEARCH i USING INDEX i2 (recency<?)`（`AFTER_CURSOR` 已补 `i.recency <= ?` 上界） |
| 带显示窗 | `SEARCH i USING INDEX i2 (recency>? AND recency<?)` |
| 每源未读（无窗） | `SCAN i USING INDEX i1` |
| 每源未读（带窗） | `SEARCH i USING INDEX i2 (range)` + `USE TEMP B-TREE FOR GROUP BY` |
| 未读三联 | `SEARCH i USING INDEX i1 (feed_id=?)`，每个 `json_each` 值一次 |
| 清理候选 | `SEARCH i USING INDEX i2 (recency<?)`（单条 `LEFT JOIN texts` + `.iterate()`） |

注：带窗的每源未读**不走 i1**（`GROUP BY` 要临时 B 树）。「i1 服务每源列表与每源未读」只在无窗时成立。范围标读、撤销与清理已走单事务窄批量方法（`selectUnreadIdsForScope` / `markItemsRead` / `unmarkItemsRead` / `deleteItems`），不触碰 `texts` 表。

### 5.4 记录 vs 视图
`src/domain.ts:ItemRecord` / `FeedRecord` 是存储权威形状（zod `.strict()`，缺省即「没有」）；`src/item-view.ts:itemViewOf` 是发给界面的投影，不写回。给条目加字段必须两边显式决定；`rebuildItem` 按 schema 字段表重建，避免三处手写重建漏字段。

四个时间与三个读态——混用任何两个都会产生「看起来对、跨零点错」的 bug：

| 名字 | 来源 | 唯一用途 |
|---|---|---|
| `publishedAt` | feed | 显示窗（今天/近 3 天/近 7 天）、排序首选 |
| `fetchedAt` | 宿主 | 排序回落、正文缓存淘汰 |
| `lastAttemptedAt` | 宿主 | 轮转刷新的陈旧度（失败也算尝试） |
| `lastFetchedAt` | 宿主 | 界面「上次成功」；从未成功 ⇒ 缺省 |

`readAt` 有值即已读；`keptUnread` 是**独立**状态（只保护批量标读，单条打开会清掉）；`starred` 必填布尔。显示窗只决定「看哪些」，`markAllRange` 只决定「标哪些」——两者互不代写。

### 5.5 备份、迁移与回滚
- 备份 = 停插件后整目录拷贝；`rss.db` 要与 `-wal` / `-shm` 一起（只拷主库可能丢掉最近事务），`config.json` 是订阅唯一可备份副本（丢它等于退订全部）。
- 恢复前跑 `node scripts/verify-backup.mjs <目录>`：只读校验四类（缺文件 / `PRAGMA integrity_check` / 版本区间 / 有库无订阅），退出码 2 = 拒绝恢复。
- 迁移只前向：v1–v4 → v5 共四条路径，升级后**旧版插件打不开**这个库（版本闸只认自己那版）。没有 down migration，回滚 = 从备份恢复。
- 默认导出目录 `~/.rss-reader` **不在备份范围**：导出物是用户自己的文档，插件不删除也不备份它。
- `config.json` 的 `version` 是**硬相等**（`src/storage/config-file.ts:CURRENT_CONFIG_VERSION`）：读到未来版本宁可打不开，也不按当前格式硬解释。

## 6 历史因果：七次事故，同一类病

**判断：过去六周的每次数据事故都源自同一个模式——同一件事被两个地方各写一遍；修复都不是加防御，而是删掉其中一份。**

| 病象 | 根因 | 修法 | 证据 |
|---|---|---|---|
| 列表里同一篇文章出现两条（本机 162 条里 40 组） | 身份依据会变：爱范儿 guid 从 `?p=…` 换成永久链接，依据一变派生出第二个 id | 候选身份表 + 落库前链接反查 + 一次性存量合并（幸存者取最早） | `661bbde`；`tests/identity.test.mjs`；`item-id-*` |
| 退订后星标/已读永久丢失（隔离副本：20 条删 4 条、星标 2→1） | 调用方自己拼「列全部→逐条删→删源」，三步无事务；五个模块五种假设 | 收成 `deleteSubscription` 一次变更；顺序固定「先写 config，再事务删库」；装载期孤儿报告 | `63fdc29`；`tests/store-contract.test.mjs`；`store-退订不删条目` |
| 详情页逐篇读，角标不降、重载又变未读 | `article` 在抓取**前**取快照，抓完整体重建写回，覆盖了并发 `markRead` 写入的 `readAt`（同批 7 次标记，命中缓存 3 条存活、真写盘 4 条全丢） | 新增 `updateItem(fn)` 原子读改写，四处写入统一改用它 | `2614912`；`tests/article-markread-race.test.mjs` |
| 插件从某时刻起完全不可用，`dev_plugin_status` 显示 `[failed]` | 热重载时上一代 fiber 的 HTTP 路由没释放，新一代注册撞 `webserver: duplicate prefix route`；错误只躺在注入器日志里 | 注册失败先写插件日志与恢复步骤再原样抛出；恢复靠 `dev_clear_routes` 或重启 | `1827b9f`；**该提交同时更正了「静默 7 小时」：按 UTC 对齐是约 2 分钟**（原说法把文件 mtime 本地时间当成了日志时间） |
| 10 万条条目刷新时内存爆掉 | 全局正文预算闸门用 `allItems()` 把每份正文都解出来：堆峰值 1865 MB / RSS 3173 MB，验收线 300 MB | 新增 `listArticleCacheEntries()` 只回 `{id, chars, fetchedAt}`，逐条 parse 用完即弃：60.4 MB | `560bdf9` + `cce9ca5`（1865 的出处与打字错更正）；`tests/perf/article-perf.test.mjs`；`refresh-正文闸门改走整表` |
| `apply` 里 await 之后注册 effect，热重载时抛 `cannot create effect on inactive context` | 生命周期搬迁后 `session.start()` 是异步的，容易顺手 await，fiber 可能已被 dispose | 明确「apply 同步、异步进模块」，并用假 ctx 记录 effect 登记时机 | `eeae86b`；`tests/apply-sync.test.mjs` |

附带一条同源事故：`try { await fiber.dispose() } catch {}` 吞掉失败导致域句柄永久泄漏 → 全仓库禁止空 catch（`ee0518a`）。

第七次更值得记，因为它证明「测试全绿 ≠ 插件能用」：

| 病象 | 根因 | 修法 | 证据 |
|---|---|---|---|
| 2026-10-13 真机日志两次 `装载失败：Error: database is not open`，夹在两次成功装载之间；364 个测试（当时的套件规模）、两个构建全绿 | teardown 是「abort → 同步 `database.close()`」，而 `refreshNow` 进入时已用 `ready()` 抓住 store，面板刷新那条路径**不带 signal**，`abort()` 到不了在途轮次；旧存储域的 `await domain.close()` 恰好等了写链排空 | 新增 `refreshSignal(own)` 用 `AbortSignal.any` 叠加本代 signal；`stop()` 等装载链与在途刷新落定再关句柄 | `a54206f`；`tests/teardown-race.test.mjs`（39 行假 ctx 直接驱动生命周期） |

这些事故的共同教训不是「要加防御」，而是：① 判据有两份实现时，先删一份再谈修复；② 断言在、窗口不在 = 没测（`refresh.test.mjs` 本来就有「回填不得动已读态」，但它先设好 `readAt` 再刷新，压根没有并发窗口）；③ 测试全绿只证明 `lib/` 里的逻辑自洽，证明不了插件在宿主里活着——路由注册、服务注入、teardown 时序只有真机能验。

## 7 被否决的替代方案

**判断：这些方案不是「没想到」，而是当时的约束下最优解；约束一变就该重新考虑——先看最后一列。**

| 方案 | forces | 为什么否决 | 何时重新考虑 |
|---|---|---|---|
| 端点手写 `payload as` / `String(x ?? '')`（H1 的「不引入 zod」裁决） | 28 个端点里 23 个接 payload；zod 从 `ef50cba` 起已是运行时依赖、`domain.ts` 一直在用 | 2026-11-14 重开裁决：23 处 `payload as`、7 处 `String(x ?? '')`，「缺字段」与「空串」不可分——`saveViewPreferences` 缺键会把默认视图写盘，`saveReadingProgress` 缺 `ratio` 把进度写回 0 | 不会——解析已收进 `defineEndpoint`，由类型系统接管 |
| 继续用 DSH 存储域 | 域是「整份进内存 + 每次写整份重写」；200 源 × 500 条下一次批量标读 **4.1 s** | 自持 SQLite：`src/storage/db.ts` 头注释记录了这次测量 | 宿主提供事务型、带查询能力的 KV |
| FTS5 虚表做搜索 | 中文分词、外置依赖、10 万行规模；现有实现是 worker 里逐词子串匹配 | 命中面小、可控、零依赖；真实库里没有任何 FTS 表（`sqlite_master` 实测） | 搜索延迟或召回成为瓶颈、需要词干/排序 |
| 宿主常驻定时器定期同步 | 卸载不留残余是验收硬项；刷新已有装载 + 面板打开两个入口 | 不做：`README` 与 `src/index.ts` 都写明「不设常驻定时器」 | 需要后台同步/离线推送，且有宿主级调度器 |
| 每源正文配额 | 曾按源各给 8M；50 源用户实际额度 50×8M ≈ 4 亿字符 | 2026-10-11 改成**全局** 8M（`src/config.ts:maxArticleCacheChars` 自述：所有源数 > 1 的用户额度缩小约 50 倍） | 源数多且需要差异化配额（现在只能用户手调总量） |
| 客户端求值「全部标已读」 | 客户端只有已加载的几页（每页默认 300） | [ADR-0008](adr/0008-mark-all-is-evaluated-by-the-host.md) 记录的案例：19 条未读、已加载 0 条时候选是 0，用户必须反复「加载更多」；改成宿主在库全量上求值 | 不会——除非列表改成全量下发 |
| 所有错误统一顶部 toast | FR-03 要把事件型提示统一 | 首屏取数失败会空屏，而 toast 10 秒后消失；改成两级：取数失败 `loadError` 常驻，动作失败走通知（[ADR-0012](adr/0012-error-feedback-has-two-levels.md)） | 有常驻错误区可替代通知 |
| 一次性迁移 + 切换入口（存储域 → SQLite） | 老数据在 `storages/rss_reader.json` | 迁移完成即下线：老文件与迁移代码都已删除，代码里没有任何路径再读它（`4462596` / `6e0a9a8`） | 不会——数据已搬走，装回旧版只会读到空库 |

读法：否决理由里的 forces 若已变化（规模、宿主能力、用户结构），这一行就该重开；只改「为什么否决」的措辞而不改 forces，是给旧决定化妆。

## 8 变更影响与维护

**判断：改动的连锁面由「声明在哪」决定，不由文件在哪决定；下表每一行都能用一条命令验证。**

| 要改什么 | 按顺序改 | 会破坏什么 / 要跑什么 |
|---|---|---|
| 加一个端点 | `src/shared.ts:ENDPOINT_NAMES` → `src/endpoint-payloads.ts` → `src/endpoints*.ts` 表项 → `src/endpoint-contract.ts` → 客户端动作 | 漏任何一处都是编译错误（`EndpointPayloads` / `EndpointReplies` / `AccountEndpoint` 穷尽性）；`tests/endpoint-registry.test.mjs` |
| 加条目字段 | `src/domain.ts` schema（`rebuildItem` 自动覆盖）→ `src/storage/db.ts` 升版本 + 加列 → `store-sqlite.ts` 的 `ITEM_SELECT` / `UPSERT_ITEM` / `toItemRecord` → `src/item-view.ts` → 客户端 | 漏 schema ⇒ zod `.strict()` 拒读整条记录（不是静默丢字段）；漏列 ⇒ `no such column`；漏 view ⇒ 界面看不到；回填通则：**能算的才回填**（v4 `link_key`），只能猜的不回填（v5 `author`，改为刷新时机会式补全）；`tests/migration-author.test.mjs` + `tests/domain.test.mjs` |
| 加正文块类型 | `src/article-text.ts:ArticleBlock` + `src/article.ts` 抽取 → `src/article-text.ts` 纯文本投影 → `src/article-markdown.ts` Markdown 投影 → `src/client/article-pane.tsx` 渲染 → `search-worker.ts` / `tools.ts` 命中面 | `runs` 与 `text` 必须同一规则；`inline-text 仍走 htmlToText` 会翻红 |
| 加客户端视图 | `ReaderState.view` 联合 → 动作工厂（`StateSlice` 登记）→ `*-view.tsx` → `src/client/index.tsx` 分流 | 跨域写入必须登记进 `store.ts` 的「四块的分界」表；`tests/nav-persistence.test.mjs` |
| 改显示窗判据 | `src/display-window.ts` → `src/item-page.ts:fenceKeyOf`（窗口进游标栅栏）→ `src/unread.ts` 的窗口账 → `src/client/window-control.ts` | 游标栅栏、列表、账目、客户端档位四处必须同改；**不碰清理**（清理按 `recency` + `cleanupAfterDays`）；`tests/display-window.test.mjs` + `tests/time-window-endpoints.test.mjs` + `显示窗-*` |
| 改刷新调度 | `src/refresh.ts:selectStalestFeeds` / `src/feed-intent.ts` / `src/config.ts` 默认值 | 改 `lastAttemptedAt` 语义会让失败的源饿死或反复重试；`tests/refresh.test.mjs` 的饥饿不变式 |
| 改正文缓存预算 | `src/config.ts:maxArticleCacheChars` → `src/refresh.ts:capArticleCache` → `src/retention.ts:selectArticleEvictions` | 预算语义从「每源」改成「全局」是一次破坏性变更（§7）；`tests/retention.test.mjs` + `refresh-正文闸门改走整表` |
| 改键盘映射 | `src/keys.ts:resolveReaderKey` → `src/keys.ts:READER_KEY_HELP`（帮助浮窗逐行读它）→ `src/client/keyboard-routing.ts`（view 守卫）→ 动作 | 漏第三层 ⇒ 键在别的视图里误触发；`tests/keys.test.mjs` + `tests/keyboard-routing.test.mjs` |
| 改可调参数 | `src/config.ts` 默认值 → `src/settings-schema.ts` 范围 → `src/storage/settings-file.ts` 白名单 → 设置页 | 三处任一漏改 ⇒ 保存了但读不到；`tests/settings-endpoints.test.mjs` |

可自动校验的结论（本轮已跑，见验证记录）：内部链接可达、`file:symbol` 全部存在、`ENDPOINT_NAMES` 43 = `defineEndpoint` 43、`src/**` 123 个模块 100% 有归属。

验证命令链（一轮收尾按顺序；测试跑的是 `lib/` 产物）：`npm run build` → `npm run build:client`（动过 `src/client` 才跑）→ `npm run typecheck`（两个工程）→ `npm test` → `npm run mutation -- --workers 2`（本机内存 < 6 GB 时降 `--workers 1`）。变异门槛**必须在 `/tmp` 隔离副本里跑**（它会改坏 `lib/`）；`--mode fast` 退出码恒非 0，fast 通过 ≠ gate 通过。发布前真机三步：`dev_reload_package` 前后都 `[active]` → 当天 `reader-<UTC 日期>.log` 无「装载失败」→ 未认证 `POST` 回 401。

覆盖矩阵（`src/**` 123 个模块，机器校验见验证记录；`src/client/**` 39 个统一归 §4，不再逐个列）：

| 归属 | 模块 |
|---|---|
| §1 接线 | `index` |
| §1/§3 契约 | `shared` `domain` `domain-error` `store` `endpoint-spec` `endpoint-payloads` `endpoint-contract` `config` `item-view` |
| §4 端点 | `endpoints` `endpoints-rsshub` `endpoints-source-pack` |
| §5 存储 | `store-sqlite` `memory-store` `storage/atomic` `storage/db` `storage/config-file` `storage/settings-file` `storage/log-file` `storage/paths` |
| §4 采集与正文 | `refresh` `subscribe` `backfill` `history` `article-date` `article` `article-load` `article-markdown` `article-export` `article-text` `html-text` `html-scan` `xml-node` `duplicates` `identity-repair` `feed-intent` `feed/fetch` `feed/parse` `feed/discover` `feed/item-id` `feed/date` `feed/candidate-check` `rsshub` `rsshub-failover` `rsshub-prefs` `rsshub-settings` `rsshub-source` `explore-catalog` `explore-catalog-fetch` `explore-template` `curated-seed` `source-pack` `opml` `probe` `radar` |
| §3/§4 编排 | `lifecycle` `concurrency` `settings-control` `search` `search-worker` `translate` `translate-blocks` `translate-copy` `translate-usage` `tools` `agent-help` |
| §3 判据 | `unread` `cursor` `cursor-fence` `item-page` `display-window` `retention` `folders` `tags` `feed-order` `preferences` `settings-schema` `author` `image-fold` `today-divider` `list-scroll` `keys` `weekly-tests` |
| §4 客户端 | `client/**`（39 个：入口/视图/动作域/纯函数） |

文档失效条件：`ENDPOINT_NAMES` 条数变化、`SCHEMA_VERSION` 变化、`ReaderStore` 方法数变化、`src/client` 新增写入域、`lib/client.js` 依赖白名单变化——任一条发生时本表的计数与版本矩阵需要重跑验证记录里的命令。

## 矛盾清单

**判断：仍有 6 条说法与事实互斥，全部是叙述性过期，没有一条改变运行时行为——所以只记录不修。**

发现代码/注释/文档互斥时只记录不修（本轮是文档任务）。已全量扫描 `src/**` 头部断言与 `README`，确认下列仍未修：

| 位置 | 说法 | 事实 | 影响 / 未修原因 |
|---|---|---|---|
| `src/index.ts` 头注释 | 「也不注册模型工具：模型可见即已记录」 | `registerAgentTools` 注册 4 个工具（`rss_search` / `rss_list_feeds` / `rss_read_article` / `rss_update_item`），`src/index.ts:apply` 调用 | 读注释会以为工具面不存在；改注释属源码改动，本轮不动 |
| `src/config.ts:Config` 字段注释 | 「仅用于首次把订阅落进存储域」「订阅源的真相在存储域里」 | 存储域已退役；订阅真相在 `config.json`（`src/store.ts:deleteSubscription` 注释亦如此说） | 误导新读者去找不存在的表；同上 |
| `src/store.ts` 窄接口注释 | 「收窄它是 33 个端点的活」 | `src/**` 共 43 个端点；按 `defineEndpoint` 块粗切实测，29 个 handler 引用 `ctx.store` | 数字已过期，不影响行为 |
| `src/refresh.ts` `maxContentChars` 注释 | 「而存储域是『打开时全量载入内存』的 KV」 | 现在写的是 SQLite；理由（限制单条正文体积）仍成立，论据过期 | 顺着注释会以为还有内存全量载入 |
| `src/preferences.ts` 的 `Preferences` 注释 / `src/client/store.ts` 视图记忆注释 | 「存储域 global 槽」「从宿主存储域读回来」 | 视图偏好读写的是 `config.json.viewPreferences`（`src/store-sqlite.ts:saveViewPreferences` → `updateConfigFile`） | 会去找不存在的域槽；同上 |
| 原 `docs/architecture.md` §1 | 「`src/` 根下的模块…只能是纯函数 / 纯常量：不 import `node:*`」 | 20 个根模块 import `node:*`；只有 client 图可达的 20 个必须纯 | 已在本文 §2 改为可达性判据 |

## 验证记录

**判断：能自动校验的结论本轮全部跑过；跑不了的（大库性能、真机热重载）一律降级为假设或已知缺口。**

| 命令 | 结果 |
|---|---|
| `npm test` / `npm run test:perf` | 1761 pass / 0 fail / 0 skipped（13.7 s）；perf 12/12（16.4 s）（`5bfd165` 前 `src/` 最终态） |
| `sqlite3 "file:$DSH_HOME/storages/rss-reader/rss.db?mode=ro" "PRAGMA user_version; …"` | 5；表行数 681 / 103 / 7 / 4 / 1 / 74 |
| `EXPLAIN QUERY PLAN` ×7（首页/续页/窗口/每源未读×2/三联/清理） | 见 §5.3，计划与索引假设一致（带窗未读例外）；`AFTER_CURSOR` 命中 `SEARCH` |
| `wc -c lib/client.js` + `gzip -9 -c … \| wc -c` | 658,263 B / 191,585 B |
| `node <import 图脚本>`（123 文件） | 值导入环 0；`folders` 回边已消除；client 图根模块违规 0 |
| `grep -c "^  { id: '" scripts/mutation/table.mjs` | 517 条变异（`judgeTests` 零漂移校验已入 `tests/mutation-runner.test.mjs`；全量 515/517 捕获 + 2 条幸存修复后定向 2/2 捕获） |
| `curl -s -o /dev/null -w "%{http_code}" -X POST …/rss-reader-api` | 401 |
| `node scripts/check-architecture-doc.mjs` | 内部链接 6/6；`file:symbol` 锚点 42/42；`ENDPOINT_NAMES` 43 = `defineEndpoint` 43；模块归属 123/123；测试引用 26/26；变异条目 23/23 |
| `wc -l docs/architecture.md` | 314 行（上限 405，目标 300–360） |
| 新鲜读者测试（无上下文子代理，6 问） | 6/6 答对（见下） |

新鲜读者 6 问：①加条目字段要动哪些层 ②未读账为什么不会漂 ③退订最坏留下什么 ④改显示窗会破坏哪些测试 ⑤一次故障的根因与防线 ⑥哪条不变量没有变异条目保护。判分锚点依次为 §8 / §3+§4.5 / §4.4 / §3+§5.4 / §6 / §3；结果 **6/6 命中**。读者仍指出的不清楚处已修入正文：加字段症状与回填通则、守恒式定义、孤儿去向、显示窗影响面、答案键；余下 1 条（热重载缺口的改动边界）记入「未解问题」。

## 未解问题与假设

**判断：剩下的不确定性有 6 项，其中两项只能靠真机、两项要靠复跑或更大规模的夹具回答。**

| 项 | 状态 | 依据 / 影响 |
|---|---|---|
| `refreshConcurrency = 5` 是否合理 | **假设**（源码自述未实测） | `src/config.ts:Config` 注释给出待测实验；当前值只是「不比现状差」的占位 |
| 10 万行性能（334 页 493 ms、正文闸门 60.4 MB） | 继承的**实测**，本轮未复跑 | 来自 `src/store-sqlite.ts` 注释与 `tests/perf/`，合成夹具 |
| `sqlite3` CLI 看到的 `PRAGMA foreign_keys` 为 0 | **实测**的边界事实 | 这是**连接级**设置；插件连接在 `openDatabase` 里开，外部工具默认关——手工改库时级联不会生效 |
| 带窗每源未读的 `TEMP B-TREE` 在大库上的成本 | **假设** | 真实库 681 行无法暴露；`tests/perf/overview-scale.test.mjs` 未覆盖该变体 |
| LSP `findReferences` 只返回同文件引用 | **实测**的工具限制 | 本轮改为源码级 import/引用扫描；跨文件引用计数未得到 LSP 背书 |
| 热重载类故障（duplicate route、服务未注入） | **已知缺口** | 只能靠真机三步（`dev_reload_package` → 日志无「装载失败」→ `POST` 回 401）。边界：只改 `src/client/**` 不触发 duplicate route，但漏 `npm run build:client` 会加载旧 UI（注入器自愈日志会报 `lib/client.js 过期`） |
