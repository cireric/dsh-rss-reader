# PLAN —— 开发路线

> **只放未来**：这里只记「接下来做什么、按什么顺序」，不记已完成的历史。
> 已完成阶段的验收、遗留与版本账目 → [feature-status.md](feature-status.md)；有独立论证的决定 → [docs/adr/](adr/)。
> **状态词**：`待拍板` / `待开工` / `进行中` / `已排期` / `暂缓`。
> **完成定义**：按 [AGENTS.md](../AGENTS.md) 的四道门槛 + 真机三步。本文件不抄门槛。
> 每项的详细论证（成本 / 风险 / 冻结理由）在 draft.md 的对应条目或本轮审查记录，本文件只排顺序。

## 当前

**基线 `main` @ `5bfd165`（领先 `origin/main` 9 个提交，未推远端 / 未打新 tag）**：已发布 tag `v0.4.0` = `db2cd0c`；2026-12-27 完成架构收口（`c32419a..f7d4f6e`）、P0（`a9c3fe3`，M1–M4）与 P1（`5bfd165`，M5–M14）修复及真机验收，账目见 [feature-status.md](feature-status.md) 与 [architecture.md](architecture.md)。

## 阶段路线

### 待拍板 / 轻量收口（随时可开小轮）

| 项 | 状态 | 范围与前置条件 |
|---|---|---|
| 死代码与历史兼容面退场 | 待拍板 | `normalizeLegacyArticle` / `paragraphs` 兼容读、`isFrameable` / `texts.frameable` / `fetch.ts:onResponse`、`ReaderStore.allItems()` 及零调用窄接口/无用导出类型与配置；删前确认真机无旧缓存且无外部引用 |
| RSSHub failover 内网策略统一 | 待拍板 | 先明确是否允许自建局域网 RSSHub 实例，再对齐 `refresh.ts`、`radar.ts` 与 `testRsshub` 的 `trustedTarget` |
| 测试与门禁基建加固 | 待开工 | 修复 `tests/scroll-dom.test.mjs:6520,6532` 的 jsdom inspect 断言（[pitfalls §2.8](pitfalls.md#28-断言-jsdom-节点的存在性先转布尔值)）；收齐 `memory-store.ts` 5 处契约分叉进 `reader-store-contract.mjs`；为 19 个 host 模块补变异并加固 `incremental.mjs` 依赖图与 worker 进程组清理 |

### 等触发，不排期（谁先碰谁顺带）

| 项 | 状态 | 触发条件 / 入口 |
|---|---|---|
| SQLite `i_unread` 部分覆盖索引与 `i1` 扩展（含 EN-02 大库压测） | 暂缓 | 需升 `SCHEMA_VERSION` 5 → 6（旧插件将打不开），随下一次业务表结构变更合并迁移，并顺带跑真实大库压测基线 |
| 前端渲染与缓存性能轮 | 暂缓 | `useSyncExternalStore` + selector + `React.memo` 及翻译内存缓存 LRU；出现真实长会话卡顿或内存增长时单开轮并配基准 |
| 巨型文件渐进拆解与 bundle 瘦身 | 暂缓 | 8 个 800–1,720 行文件按变异锚点渐进拆分、`lib/client.js` 剥离注释（参考 draft §4） |
| 低风险纵深硬化与注释同步 | 暂缓 | `log-file.ts` 文件权限收紧（0600）/ `keepDays` 校验；清理 [architecture.md](architecture.md#矛盾清单) 矛盾清单里的过期源码注释 |
| R15-01 + R15-02（实例池 `save()` 合并小票） | 暂缓 | 下次为实例池加功能，或用户报「实例池回退 / 遗留键改了没生效」（draft §4b） |
| R15-03 周测代次跨重启归零 | 暂缓 | 下次动 `weekly-tests.ts` / 游标栅栏，或真机出现翻页重复 / 漏行（draft §4b） |
| EN-04 发布脚本 | 暂缓 | 发版节奏稳定后按需补齐（draft §4） |

## 暂缓 / 不做

| 项 | 状态 | 理由 |
|---|---|---|
| EN-01 CI L1（push / PR 跑 `gate.sh`） | 暂缓 | 单人单机直推（远端只有 `main`），CI 与本地 `gate.sh` 同构且需重建 harness 的 host/client 产物（成本分钟级）。触发：第二台机器 / 第二位贡献者 / 对外分发 |
| R10 右侧边栏单栏 | 暂缓 | 第二套 UI 的维护成本；主面板左栏已有 `u` 收起 |
| R13 `/rss` 命令 | 暂缓 | 4 个 Agent 工具已覆盖 |
| 后台定时刷新 | 已跳过 | 2026-11-13 已决定不设常驻定时器 |
| 源改名 / 元数据编辑 | 暂缓 | 无真实「标题乱码必须改名」样本 |
| 抓取代理 | 暂缓 | 需重做 SSRF / DNS 策略，不顺手加 |

**已裁定的「不做 / 等真实痛点」**（2026-11-28）：TR-01（译文持久化，与「译文是阅读期投影」的领域定义冲突）、TR-02（内联语义，成本最高）、TR-04（标题/表格/alt）、TR-05（AI 摘要）——全部冻结。

## 怎么用这份文件

1. **选定一项** → 状态改 `进行中`，并建 / 扩展 `.scratch/<slug>/spec.md` 与 `issues/`。
2. **做完一项** → 从本文件删掉该行（历史在 `feature-status.md` 与 spec 里）；决定若值得独立论证就写 ADR，否则留在 spec 的 D 系列。
3. **新想法** → 先进 `.scratch/optimization-backlog/draft.md` 当候选，不直接写进本文件；拍板后再列到这里。
4. 本文件保持在**一屏可读**；超了就说明该把某项开成 spec 了。
