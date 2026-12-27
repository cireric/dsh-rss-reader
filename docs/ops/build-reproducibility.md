# 可复现构建（依赖盘点与干净目录复现）

> 适用范围：本仓库的 host 半（`src/` → `lib/`）、client 半（`src/client/` → `lib/client.js`）与四条门槛。
> 结论先说：**构建不依赖 npm 安装，依赖的是本机的一份 DSH 源码 checkout**（且该 checkout 必须已经构建过——
> 被 link 的包指向未提交的 `lib/`，见 §5 第 6 条）。所以「锁定版本」在本仓库
> 目前等价于「锁定 checkout 的那个 tag」——没有锁文件，也没有任何一行 npm install。
> 本文记录**现状**与**可复现命令**；锁文件与 CI 的方案在 §7（A 已落地；CI 暂缓，触发条件见 `docs/PLAN.md` 的「暂缓 / 不做」）。

## 1. 依赖从哪来

`scripts/build.sh` 每次构建都从 checkout **现链**：往 `node_modules/` 里建软链，指向 checkout 内的目录。
它自己探测 checkout（`$DSH_CHECKOUT` → `~/dsh-harness` → `~/dsh` → `~/.dsh/dsh-harness` → `~/deepseek-harness`），
找不到就 `exit 1`。

| 包 | 来源（相对 checkout） | 用途 |
|---|---|---|
| `fast-xml-parser` | `.pnpm/fast-xml-parser@5.11.1` | **运行期**（`src/opml.ts` 解析 OPML） |
| `zod` | 顶层的 `node_modules/zod`（→ `.pnpm/zod@4.6.6`） | **运行期**（端点参数校验） |
| `schemastery` | `vendor/schemastery` | **运行期**（`Config` 的 schema 本体） |
| `@deepseek-ai/dsh-home-paths` | `packages/util/home-paths` | **运行期**（`$DSH_HOME` 解析） |
| `cordis` / `@deepseek-ai/cordis` | `vendor/cordis` | 类型（`Context`）；两个名字都要链，socket 增强按带 scope 的名字写 |
| `@deepseek-ai/dsh-tools` | `packages/core/tools` | 类型（`ToolDefinition`） |
| `@deepseek-ai/dsh-host-webserver` | `packages/host/webserver` | 类型（`import type {}` 的模块增强） |
| `@deepseek-ai/dsh-client-ui-slots` | `packages/client/ui-slots` | 类型（`SlotRegistry` 等） |
| `@deepseek-ai/dsh-client-ui-renderer` / `-ui-layout` / `-ui-sidebar` | `packages/client/*` | **邻接类型依赖**：本仓库不 import，但 `ui-slots` 的声明合并要靠它们进编译图 |
| `@deepseek-ai/dsh-llm` / `-system-prompt` | `packages/llm/llm` / `packages/core/system-prompt` | 同上（邻接类型依赖） |
| `cosmokit` | `vendor/cosmokit` | 同上（cordis 的伴生类型） |
| `@types/node` | checkout 的 `node_modules/@types/node`（**22.20.1**） | 编译期类型 |
| `@types/react` | checkout 的 `.pnpm/@types+react@18.3.31` | 编译期类型（客户端半） |

运行时依赖 `zod` 走 checkout **顶层的中间层链接**（`node_modules/zod` → `.pnpm/zod@<ver>`），不直接把
`.pnpm/zod@<ver>` 钉进本仓库：顶层链接是 `pnpm install` 每次都会重写的，宿主升级换版本后仍然有效。
直接钉版本目录会在升级把旧版本从 store 删掉后变成悬空链接，装载期才炸（2026-11-16 事故，判据见
`docs/pitfalls.md` §1.6）。

**工具链**（不在 link 列表里，必须自己在 PATH 上）：

| 工具 | 位置 | 版本（本轮实测） |
|---|---|---|
| `tsc`（构建与类型检查） | `scripts/build.sh` 链自 `$CHECKOUT/node_modules/.bin/tsc` → `node_modules/.bin/tsc` | 7.1.0-beta（2026-12-27 实测；历史盘点为 6.0.3） |
| `tsc`（另一编译器，用来验证类型边界） | nvm 全局 | **7.0.2** |
| `tsdown`（客户端打包） | `scripts/build.sh` 链自 `$CHECKOUT/node_modules/.bin/tsdown` → `node_modules/.bin/tsdown` | 0.22.2（历史盘点值；需先跑 `npm run build`） |
| Node.js | 系统 | v26.15.1（`package.json` `engines.node >= 22.5.0`，dsh 0.2.2 起要求 ≥ 24.9；`peerDependencies` 已声明 `react`） |

当前基线 checkout：`0.3.0-rc.5`（`dsh-version.json` `line: 0.3`；本文 2026-11 实测盘点基于当时的 `dsh-v0.2.2-rc.3` HEAD `38a6a5c9`）。

## 2. 硬依赖与失败形态（都实测过）

| 情形 | 结果 |
|---|---|
| `$DSH_CHECKOUT` 未设、HOME 下也没有 checkout | `npm run build` **exit 1**，消息 `build: cannot locate the dsh checkout (set DSH_CHECKOUT)` |
| checkout 存在但缺某个 link 目标 | `build: dependency target missing: <path>`（`exit 1`） |
| 链接建好但解析不到（悬空链接） | `build: 链接后解析不到 node_modules/<pkg>/package.json（悬空链接？target=…）`（`exit 1`） |
| 未先跑 `npm run build` 直接跑 `build:client`（且 PATH 无 tsdown） | `sh: tsdown: command not found`（`exit 127`）—— 见 pitfalls §1.12 |
| 在**本机**的干净目录里构建（不设 `DSH_CHECKOUT`） | **exit 0**：`build.sh` 会自动探到 `~/.dsh/dsh-harness` ⇒ 「干净目录」不等于「干净环境」，要验证检出依赖必须同时换 HOME（见 §3 的表） |

## 3. 干净目录复现

> 前提：checkout 已构建过（§5 第 6 条）；干净 checkout 缺 `lib/`，第一步就 TS2307。

```bash
# 0) 复制一份不含产物与依赖的工作副本（src/tests/scripts/配置即可，docs 与 .scratch 不影响构建）
rsync -a --exclude node_modules --exclude lib --exclude .git \
      --exclude .codegraph --exclude .worktrees --exclude .superpowers --exclude .scratch \
      <本仓库>/ /tmp/clean/
cd /tmp/clean

# 1) host 构建：链接依赖（含 node_modules/.bin/tsdown）+ tsc → lib/
DSH_CHECKOUT=<checkout> npm run build                       # 期望 exit 0
# 2) client 构建：直接用 build.sh 链入的 node_modules/.bin/tsdown
npm run build:client                                        # 期望 exit 0
# 3) 类型检查（两个工程；两个编译器各跑一遍）
PATH=<checkout>/node_modules/.bin:$PATH npm run typecheck    # 期望 exit 0
# 4) 测试
PATH=<checkout>/node_modules/.bin:$PATH npm test             # 期望 exit 0
# 5) 变异门槛（隔离副本由脚本自己建；本机内存 < 6 GB 时 --workers 1 + 分 3 批）
PATH=<checkout>/node_modules/.bin:$PATH npm run mutation -- --workers 1
```

**本轮实测（`/tmp/m5-05-clean`，从一个空目录开始）**：

| 步骤 | 退出码 | 耗时 | 说明 |
|---|---|---|---|
| `npm run build`（`DSH_CHECKOUT` 指向 checkout） | **0** | 2.0 s | 生成 36 个 `lib/*.js` |
| `npm run build`（HOME 指向空目录，无 checkout） | **1** | — | `cannot locate the dsh checkout` |
| `npm run build:client`（PATH += checkout/.bin） | **0** | 0.3 s | `lib/client.js` 202.75 kB |
| `npm run typecheck` | **0** | 1.3 s | 两个工程 |
| `npm test` | **0** | 15.6 s | 537 通过 / 0 失败 |
| `npm run mutation`（第 1 批 76 条，`--workers 1`） | **0** | 336 s | 76/76 被抓到、幸存 0、基线仍绿（2026-11-15 提速前口径；现行 465 条见 §5.5） |

## 4. 构建的确定性（实测）

从干净目录构建出的 `lib/*.js` 与本仓库现有的 `lib/*.js`：**36 个共同文件逐字节一致**（同 sha256）。
历史上本仓库 `lib/` 曾多出 3 个陈年残留（`article-view.js`、`client/store.js`、`keyboard-routing.js`）及过期 `@deepseek-ai/dsh-storage-domain` 软链；
自 `5bfd165`（M14）起，`scripts/build.sh` 每次构建前都会清理过期 `node_modules/@deepseek-ai` 软链与陈旧 `lib/` 条目（仅保留 `lib/client.js` 与 `lib/client.js.map`），并按 `LC_ALL=C sort` 确定性解析 `.pnpm` 目录。

## 5. 现状缺口（盘点结论）

1. **没有锁文件**（`package.json` 只有 `^` 区间）：真正钉住版本的是 checkout 的 tag。
2. **`package.json` 的声明与实际链接不同源**：`@types/node` 声明 `^24.13.3`，实际链的是 checkout 的 **22.20.1**；
   `tsdown` 与 `tsc` 声明在 devDependencies，实际由 `scripts/build.sh` 链入 checkout 的 `node_modules/.bin/`（不走 `npm install`）。
3. **`scripts/build.sh` 探测路径写死四个候选**：换个 checkout 位置就必须显式传 `DSH_CHECKOUT`。
4. **两个 tsc 版本并存**（checkout 链入的 `node_modules/.bin/tsc` / 全局 7.0.2 复检）：`npm run typecheck` 与 `npm run build` 现已统一使用链入的 checkout `tsc`；CI 仍需固定同一 checkout 版本。
5. **变异门槛的时长**：465 条在本机（~5 GB 可用内存）默认 `--workers 2`（< 6 GB 时降到 1）。**2026-11-30 二次提速后实测 303 s**（变异合计 461 s ÷ 2 + 4 次基线），
   旧口径约 16 分钟（三轮：① 固定 `sleep` → `waitFor`/`settle`；② 通知 10 秒定时器改捕获，基线 42→17 s；③ 判据套件等待上限 900→300 ms，变异 627→461 s）。
   ② 2026-11-30 把通知的 10 秒自动消失窗口在 7 个夹具里改成捕获（`tests/helpers/timer-capture.mjs`，见 pitfalls §2.16），
   基线从 42 s 降到 17.3 s。**当前瓶颈已不是定时器**：29 条 ≥1s 的广谱变异占 86%（其中 4 条整文件级各 ~70 s，含 116 条失败用例各自的 900ms 等待）。

   **观察口径（防「又变慢」）**：

   | 工具 | 命令 | 看什么 |
   |---|---|---|
   | 耗时报表 | `node scripts/mutation-test.mjs --workers N --timings <file>` | `slowShare`（≥1s 变异占总耗时的比例）、`slowCount`、`narrowedCount`、`etaSecondsByWorkers`、`slowest` 前 15 |
   | judge 墙钟预算 | `npm run test:perf`（已接入 `scripts/gate.sh`） | `tests/perf/mutation-judge-budget.test.mjs`：9 个重 judge 的预算（scroll-dom 14s / settings-page-dom 8s / client-bundle 3s / 其余 1.5–2s）；当前 8.5 / 3.9 / 0.74 / 0.07–0.46s。预算刻意低于「10s 定时器空转形态」 |
   | 结构锚点 | `npm test` | `tests/mutation-runner.test.mjs`：judge 文件不得出现裸 `await sleep(`；撤销窗口必须只捕获不排程；judgeTests 必须有跑前漂移校验 |

   判读规则（`实测` 基线：240 条 / 141s，slowShare 72%，中位 103ms）：`slowShare` 上升说明时间集中在少数变异（先看它们是不是「广谱翻红」或「文件级回退」）；
   `slowCount` 上升说明新变异落进了重文件；`narrowedCount` 下降说明 `judgeTests` 漂移或新增条目没校准；中位数上升而 slowShare 不变 = 夹具层回归（sleep 回来了）。

6. **干净 checkout 不能直接构建**：被 link 的包 `main`/`types` 都指向 `lib/`，而 `lib/` 不进 git（`git ls-files` 为空）；只跑 `pnpm install` 时 `tsc` 直接 TS2307、运行期 `ERR_MODULE_NOT_FOUND`（2026-11-30 实测，探针目录）。换机器要先跑 harness 的 host/client 编译与 tsdown bundle（`scripts/compile-referenced-projects.ts`），这也是 CI 方案的成本大头。

## 6. 一个曾经容易误删的条目（2026-12-01 已消除）

`@deepseek-ai/dsh-storage-domain` 曾因 `src/domain.ts` 的 `defineDomain/domainTable` 是**运行期**
import 而不能删；候选 5 退役旧适配器 `createStore` / `readerDomain` 后，这条 link 与
peerDependency 已一并删除，构建图里不再有存储域包。教训保留：「运行路径不用」≠「可以删依赖声明」，
判据是那条 import 在不在编译图里。

## 7. 方案（A 已落地 2026-11-14；B/C 未采纳）

### 7.1 锁文件与依赖获取

| 方案 | 做法 | 代价 / 风险 |
|---|---|---|
| **A. 维持现状（✅ 已落地）** | 不引入锁文件；根目录 `dsh-version.json` 记「验证过的版本 + 兼容线」，`scripts/build.sh` 在链接前断言：不同 `line`（当前 `0.3.x`）⇒ **拒绝构建**，同一线但不同补丁/rc ⇒ 告警放行 | 仍然「换台机器要先有同版本的 DSH 源码」；但零新依赖、零新流程 |
| **B. 离线包缓存** | 把 §1 里 16 个 link 目标 `npm pack` 成 tarball 放进仓库/制品库，构建改为解包 | 仓库体积变大；tarball 与源码树的一致性要自己维护 |
| **C. 真锁文件** | 把这些包发布到可访问的 registry（或私有 registry）→ `package-lock.json` → `npm ci` | **需要新的依赖来源与凭证**，按 AGENTS.md 必须先授权；且与「从 checkout 现链」的既有机制二选一 |

**A 的落地内容**：`dsh-version.json`（当前 `tested: 0.3.0-rc.5` / `line: 0.3`；2026-11-14 初版为 `0.2.1-rc.5` / `0.2`）+ `scripts/build.sh` 的版本断言。
历史实测三条路径（基于当时 `line: 0.2`）：`0.3.0` ⇒ exit 1（`只在 0.2.x 上验证过`）、`0.2.9` ⇒ 告警后放行、真实 `0.2.1-rc.5` ⇒ exit 0 无告警。
B/C 都会改变「依赖从哪来」这个公共契约，**没有动**。

### 7.2 CI 分层（草案，取决于 7.1）

| 层 | 内容 | 触发 | 预算 |
|---|---|---|---|
| L1 快速 | `bash scripts/gate.sh` —— `build` + `build:client` + `typecheck`（两个编译器）+ `test` + `test:perf`（judge 墙钟预算），逐条打印退出码 | 每次改动 / push | **~32 s**（本机实测；其中 perf 14 s） |
| L2 门槛 | `npm run mutation -- --workers 2`（本机默认；可用内存 < 6 GB 时 `--workers 1`） | 每天 / release 前 | **~5 min**（465 条，本机实测 303 s；其中 9 条广谱变异占 ~4 min） |
| L3 真机 | 注入器装载 + 当天日志 + 401 | release 前，人工 | — |

L1 可以在任何有 checkout 的机器上跑；L2/L3 需要一台有内存与活体宿主的环境。
L1 已落成 `scripts/gate.sh`（不依赖任何 CI 服务）。
**CI 状态（2026-11-30 更新）**：GitHub Actions **暂缓**（单人单机直推，远端只有 `main`；CI 与本地 gate 同构，
唯一增量是「干净机器 / Linux」，干净状态本机可用 §3 的配方复现）。重启前先读两条实测前提：
①干净 checkout 里被 link 的包没有 `lib/`（`main`/`types` 都指向它，`git ls-files` 为空），只跑 `pnpm install`
连 `tsc` 都过不了（TS2307）——必须先跑 harness 的 host/client 编译与 tsdown bundle，单次成本因此是分钟级；
②`build:client` 依赖的 `tsdown` 由 `scripts/build.sh` 从 checkout 的 `node_modules/.bin` 链入（pitfalls §1.12）。触发条件见 `docs/PLAN.md` 的「暂缓 / 不做」。
L2 不上 CI（需要 `/tmp` 副本隔离与独占机器，按批手工跑）。

## 8. 未验证 / 边界

- `未验证` 另一台机器（不同 OS / 不同 checkout 位置 / 没有 nvm 全局 tsc）上的复现：本轮全部在同一台机器上做。
- `实测`（2026-11-20，R3 轮）checkout 从 `dsh-v0.2.2-rc.3` 换到 `dsh-v0.2.2-rc.5`：插件面向的九个包
  （cordis / tools / storage-domain / home-paths / ui-slots / ui-renderer / ui-layout / ui-sidebar / webserver）
  在两者之间**零源码改动**（只有 release 版本号）；L1 四步、全量 750 条测试、262 条变异与真机三步均在 rc.5 上通过。
  `dsh-version.json` 的 `tested` 已随之抬到 `0.2.2-rc.5`。
- `实测`（2026-12-26）checkout 升至 `0.3.0-rc.5`：`dsh-version.json` 已抬到 `tested: 0.3.0-rc.5` / `line: 0.3`，移除已下线的 `connection.requestRejection` 并切换为 WebServer 路由 `auth: 'required'`（见 `docs/pitfalls.md` §4.13）；`scripts/build.sh` 已去掉不再使用的 `@deepseek-ai/dsh-client-connection` 软链。
- `未验证` 跨大版本线（例如 0.4.x）的兼容性：当前只验到 `0.3.x`（`line` 为 `0.3`，跨线构建会直接拒绝）。
- `未验证` 干净目录里跑**完整** 230 条变异：只跑了第 1 批 76 条（其余两批的命令与之一致，但没有在该目录里复跑）。
- `猜测` 迁移到方案 B/C 之后 `build.sh` 的探测逻辑可以整段删除：没有验证过「解包后的目录结构是否满足类型解析」。
