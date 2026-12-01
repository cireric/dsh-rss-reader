# PLAN —— 开发路线

> **只放未来**：这里只记「接下来做什么、按什么顺序」，不记已完成的历史。
> 已完成阶段的验收、遗留与版本账目 → [feature-status.md](feature-status.md)；有独立论证的决定 → [docs/adr/](adr/)。
> **状态词**：`待拍板` / `待开工` / `进行中` / `已排期` / `暂缓`。
> **完成定义**：按 [AGENTS.md](../AGENTS.md) 的四道门槛 + 真机三步。本文件不抄门槛。
> 每项的详细论证（成本 / 风险 / 冻结理由）在 draft.md 的对应条目，本文件只排顺序。

## 当前

**阶段 1 已收口（2026-11-30）**：FR-01 / FR-02 / FR-03 与 GUI 走查六项均已完成。
**阶段 2 已收口（2026-11-30）**：拆 `src/endpoints.ts` 完成（1871 → 1432 行），账目见 [endpoints-split/spec.md](../.scratch/endpoints-split/spec.md)。

`main` = `a2f26ea`（已推送）；`package.json` 已抬到 `0.4.0`；`main` 与 `v0.3.0` tag 之间差 **93 个提交**，在阶段 3 一次性补齐。

**阶段 3 进行中（2026-12-01）**：CHANGELOG / 版本号 / feature-status 已就绪；待 `gate.sh`、备份、真机三步与 `v0.4.0` tag。

## 阶段路线

### 阶段 3 —— 发版收口（2026-11-30 对齐）

> 顺序即执行顺序。**第 4 步之后代码冻结**：只允许 docs 改动；任何 `src/` 变更都要重跑 L1 + 变异 + 真机三步。

| # | 动作 | 判据 / 说明 |
|---|---|---|
| 1 | 补 `CHANGELOG.md`「未发布」缺的两节：**FR-02 单源刷新**、**FR-03 统一通知** | 2026-11-30 实测：`grep "FR-02\|FR-03"` 零命中，现有只有 TR-03 / FR-01 / R15。FR-03 是用户可见的行为变化（提示改 toast、10s 自动消失、最多 3 条），不写等于发布说明误导 |
| 2 | 版本号 `0.3.0 → 0.4.0`（semver minor）+ `## 0.4.0 — <发版日>` 转正 | R15（端点 37→42 + config 新字段）+ FR-01 + TR-03 + FR-02 + FR-03 均为新增能力 |
| 3 | 更新 `docs/feature-status.md` 头部（版本 / main commit / 状态词）与版本账目 | 头部现写 `0.3.0` + `main = 50df13b`，均已过期（实测 HEAD `84254e2`） |
| 4 | 提交 `chore(release): 0.4.0` | 只含 docs + `package.json`，不夹带代码 |
| 5 | `bash scripts/gate.sh`；可选 `npm run test:perf` | gate 不含 perf 套件（10 万行合成夹具），跑一次是便宜补强 |
| 6 | 备份快照：`scripts/verify-backup.mjs` + `docs/ops/backup-restore.md` §3.2 在线 `VACUUM INTO` | 先备份后发；0.4.0 无新迁移，但留回滚点 |
| 7 | 发布前真机三步 | reload 前后 `[active]` / 当日日志「装载失败」0 条 / `POST /rss-reader-api` 401 |
| 8 | annotated tag `v0.4.0` + push tag | `main` 已在远端（`84254e2`，实测），只差 tag；与 `v0.3.0` 一样用 annotated |
| 9 | （可选）建 GitHub Release，notes = CHANGELOG 的 0.4.0 段 | 仓库目前只有 tag、无 Release；需写明「源码快照，不是可 npm 安装的包」（`private: true`、无锁文件） |

### 等触发，不排期（谁先碰谁顺带）

| 项 | 触发条件 | 入口 |
|---|---|---|
| R15-01 + R15-02（同一段 `save()`，合并成一张小票） | 下次为实例池加功能；或用户报「实例池回退 / 遗留键改了没生效」 | draft §4b |
| R15-03 周测代次跨重启归零 | 下次动 `weekly-tests.ts` / 游标栅栏；或真机出现翻页重复 / 漏行 | draft §4b |
| EN-02 真实大库压测 | **触发已到**（FR-02 已改刷新链路）→ 发版后一周内跑一次基线，不挡 tag | draft §4 |
| EN-04 发布脚本 | 发版节奏稳定后（本次 0.4.0 若顺利可不催） | draft §4 |

## 暂缓 / 不做

| 项 | 状态 | 理由 |
|---|---|---|
| EN-01 CI L1（push / PR 跑 `gate.sh`） | 暂缓 | 2026-11-30 对齐：单人单机直推（远端只有 `main`），CI 与本地 `gate.sh` 同构，唯一增量是「干净机器 / Linux」，而干净状态本机可复现（`docs/ops/build-reproducibility.md` §3）。CI 还必须在 runner 里重建 3.3 GB harness 的 host/client 产物（干净 checkout 没有 `lib/`，实测 TS2307），单次成本分钟级（猜测 6–12 min）。触发：第二台机器 / 第二位贡献者 / 对外分发 |
| R10 右侧边栏单栏 | 暂缓 | 第二套 UI 的维护成本；主面板左栏已有 `u` 收起 |
| R13 `/rss` 命令 | 暂缓 | 4 个 Agent 工具已覆盖 |
| 后台定时刷新 | 已跳过 | 2026-11-13 已决定不设常驻定时器 |
| 源改名 / 元数据编辑 | 暂缓 | 无真实「标题乱码必须改名」样本 |
| 抓取代理 | 暂缓 | 需重做 SSRF / DNS 策略，不顺手加 |

**已裁定的「不做 / 等真实痛点」**（2026-11-28）：TR-01（译文持久化，与「译文是阅读期投影」的领域定义
冲突）、TR-02（内联语义，成本最高）、TR-04（标题/表格/alt）、TR-05（AI 摘要）——全部冻结。

## 怎么用这份文件

1. **选定一项** → 状态改 `进行中`，并建 / 扩展 `.scratch/<slug>/spec.md` 与 `issues/`。
2. **做完一项** → 从本文件删掉该行（历史在 `feature-status.md` 与 spec 里）；决定若值得独立论证就写 ADR，否则留在 spec 的 D 系列。
3. **新想法** → 先进 `.scratch/optimization-backlog/draft.md` 当候选，不直接写进本文件；拍板后再列到这里。
4. 本文件保持在**一屏可读**；超了就说明该把某项开成 spec 了。
