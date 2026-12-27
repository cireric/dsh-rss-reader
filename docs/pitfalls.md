# 踩坑与开发经验

本文件记录容易复发的失误、成因与验证入口，不复述当前实现和完整操作流程。
强制规则见 [AGENTS.md](../AGENTS.md)，产品行为见 [功能规格](google-reader-feature-spec.md)，
架构决定见 [ADR](adr/)，构建与恢复操作见 [运维文档](ops/)。改代码前先扫标题，按触发条件查阅。

条目保留既有编号以便定位。每条回答：**什么情况下会踩 → 为什么 → 如何避免 → 依据在哪**。
`实测` 指记录中的历史实验或真机样本，不代表当前重测；`源码核对` 指所列文件与符号；
没有实测样本的推断放「待验证」，已知限制与已决定不做的事项另列。

## 工程与测试陷阱

### 一、构建与验证

#### 1.1 测试读取构建产物，host 与 client 要分别更新

**触发**：源码已改，测试全绿，实际行为却未变。
**原因**：测试读取 `lib/`；`npm run build` 不更新客户端单文件 bundle，旧产物仍能被正常加载。
**做法**：按 `AGENTS.md` 的构建流程更新受影响产物后再测；共享模块被客户端消费时也要重打 bundle。
自 `5bfd165` 起 `scripts/build.sh` 会清理陈旧 `lib/` 条目（保留 `lib/client.js`/`.map`）与过期 `@deepseek-ai` 软链，但仍不负责更新客户端 bundle。
**依据（源码核对）**：`package.json:scripts`、`scripts/build.sh`、`tsdown.config.ts`；
`tests/client-bundle.test.mjs` 的「产物不能过期」只扫描 `src/client/`，不守 host 或根目录共享模块的新鲜度。

#### 1.3 变异只能修改隔离副本，副本本身也要可信

**触发**：手工变异污染运行中插件的 `lib/`，或副本缺文件导致每条变异都失败。
**原因**：注入器会监视产物；测试又不只读取 `lib/`，还会读源码、脚本和 README 等文件。
**做法**：遵守 `AGENTS.md` 的外层隔离要求。当前 runner 还会自动建立临时 worker 副本，
只在副本应用变异，并先检查副本基线；手工修改或硬杀后复用的副本应从干净产物重新准备。
单 worker 超过预算时可完整分批，不能靠增加并发或省略条目绕过资源与覆盖要求。
**依据（源码核对）**：`scripts/mutation-test.mjs:main`、`scripts/mutation/worker.mjs:seedWorkerCopy` / `runWorker`。
当前 worker 会逐条打印结果；预算常量在 `scripts/mutation/host.mjs`，不以历史耗时推算当前进度。

#### 1.4 变异锚点取自真实产物，且必须唯一命中

**触发**：变异被记为「未应用」，或替换落在错误的同名片段上。
**原因**：tsc 与 tsdown 会改变空白、引号和表达式形状；源码字节不是产物字节。
**做法**：构建后核对目标文件，确认 `from` 恰好出现一次；源码判定删除或搬迁时同步更新变异。
**改了被锚定的分支（哪怕只是加一个条件）也要立刻重锚**：旧 `from` 串会失配，条目记「未应用」。
单跑 `npm run mutation -- --mutations <id>` 确认应用 1/1 且 caught，别等全量 gate 才发现。
锚点应用成功只证明改到了代码，是否观察到目标缺陷另见 §2.7。
**依据（源码核对）**：`scripts/mutation/worker.mjs:applyMutation`；
`tests/mutation-runner.test.mjs` 的「变异锚点：每条 from 在目标文件里恰好命中一次」。
**实测（2026-12-03）**：`enterManagementView` 增加「探索自指层」判定后，`return-stack-探索入栈` 的旧 from 不再命中，随本轮改动一起重锚。

#### 1.4b 同一源码可能有两份产物，变异要命中判据执行的那份

**触发**：改了 `lib/preferences.js` 的默认值，DOM 用例却不失败。
**原因**：共享模块经 tsc 生成独立文件，又被 tsdown 内联进 `lib/client.js`；DOM 判据执行的是后者。
**做法**：先确定判据加载哪份产物，再写变异。两份产物需要分别守护时，各配自己的 `judges` / `judgeTests`；
不要用仅存在于 DOM 文件的测试名过滤 host judges，零命中陷阱见 §2.14。
**依据（实测，2026-11-21）**：改独立产物时 DOM 用例不红，改 bundle 内联副本时同一用例翻红。
当前条目见 `scripts/mutation/table.mjs` 的「client-默认值写成折叠」及其「bundle 副本」。

#### 1.5 批量替换可能跨段误删，成功退出不代表改对

**触发**：批量改写后客户端入口 import 块消失，bundle 大幅缩小。
**原因**：跨段正则的匹配范围超过了预期修改区域。
**做法**：先读当前文件，以唯一、局部锚点替换；核对 diff 中的删除范围，再构建与测试。
**依据（实测）**：历史事故中 bundle 从 178KB 降至 56KB；体积变化只是异常信号，不替代源码差异核对。

#### 1.6 依赖直链版本目录，会在宿主升级后悬空

**触发**：宿主升级后装载报 `Cannot find package 'zod'`。
**原因**：旧链接直接指向 `.pnpm/<pkg>@<ver>`；宿主安装依赖时清掉旧版本目录，链接随之失效。
**做法**：优先链接 checkout 顶层的中间层 `node_modules/<pkg>`，链接后验证目标可解析。
依赖获取方式与干净环境复现统一见 [可复现构建](ops/build-reproducibility.md)，不另存一套安装流程。
**依据（实测，2026-11-16；源码核对）**：zod 悬空链接导致装载失败；
`scripts/build.sh:link_pnpm` / `link_pkg` 现有目标存在性与链接后解析检查。

#### 1.7 第三方依赖会进入客户端 bundle，不能照搬 host 序列化器

**触发**：为客户端复用 host 功能，连带引入第三方依赖及其传递依赖。
**原因**：`neverBundle` 之外的依赖会被实际打包；host 可用不代表适合浏览器。
**做法**：客户端依赖边界以 `tsdown.config.ts` 为准；跨端共享的是零宿主依赖的纯逻辑，而非 host 适配器。
**依据（源码核对）**：`tsdown.config.ts:neverBundle`、`src/client/source-pack-opml.ts` 的浏览器侧序列化边界。

#### 1.7b 放在 `src/` 根不等于浏览器可用：`article.ts` 是 host-only

**触发**：共享函数放进 `article.ts` 后类型检查、客户端构建均成功，浏览器调用却失败。
**原因**：它传递引入 `node:crypto` 与抓取层；当时的 tsdown 会把内建依赖留成 `require("node:crypto")`，
而不是在浏览器构建阶段拒绝。
**做法**：客户端可达的纯函数放零 Node 依赖的模块，host 模块可按需 re-export；检查传递依赖而非只看函数体。
**依据（实测；源码核对）**：同形载荷曾构建成功、加载时失败；`src/article.ts` 的 imports、`src/article-text.ts`。
`tests/client-bundle.test.mjs` 的外部依赖白名单会拒绝 Node 内建，报错措辞是「未预期的外部依赖」。

#### 1.7c 要直接单测的共享函数，应放在 host 也会产出的路径

**触发**：纯函数放进 `src/client/` 后，单测 import `lib/client/<name>.js` 报 `ERR_MODULE_NOT_FOUND`。
**原因**：host 工程排除 `src/client/`；client 工程只打单文件 bundle，不逐个产出对应 JS。
**做法**：需供单测直接 import 的跨端纯函数放 `src/` 根，由客户端相对引用；同时满足 §1.7b 的运行依赖边界。
历史 `lib/client/` 残留不能作为产出路径的证据。
**依据（实测，2026-11-28；源码核对）**：`today-divider.ts` 曾放错目录；
`tsconfig.json:exclude`、`tsdown.config.ts`、`tests/today-divider.test.mjs` 的 import。

#### 1.9 基线异常先做干净构建与串行复跑，不凭关联性归因

**触发**：看似无关的测试稳定失败，或只在并发负载下偶发失败。
**原因**：前者可能是残留产物，后者可能是固定延时同步点受 CPU 争抢影响；也可能是真实回归。
**做法**：用干净重建的隔离副本排除产物污染，再串行复跑区分并发干扰；保留失败证据，不能据此把红灯直接判作环境问题。
固定等待的根治见 §2.13，变异隔离见 §1.3。
**依据（实测，2026-10-11）**：曾分别复现残留变异导致稳定失败、并行 jsdom 定时断言导致偶发失败。

#### 1.10 worker 并发与测试文件并发相乘，会耗尽整机内存

**触发**：变异运行时整机失去响应，而非单个测试进程报堆溢出。
**原因**：多 worker 各起一套并行测试；仅限制某个 V8 堆不能限制进程树的总内存。
**做法**：同时约束 worker 数、套件文件并发、子进程堆与低内存水位，显式 `--workers` 也受上限约束。
macOS 水位不能只看 `os.freemem()`：它不计可回收的 inactive/file cache，曾造成看门狗误触发。
**依据（实测，2026-10-16；源码核对）**：无 swap 的事故机器出现 node JetsamEvent，原因为 `vm-compressor-space-shortage`。
当前参数归 `scripts/mutation/host.mjs`；执行约束在 `suite.mjs:runSuite` / `worker.mjs:runWorker`，
由 `tests/mutation-runner.test.mjs` 的「宿主资源闸」守护。运行并发选择仍以 `AGENTS.md` 为准。

#### 1.11 共享模块的 DOM 类型会越过 host 类型边界

**触发**：同一共享文件在一个编译器下通过，在另一个下报 `Cannot find name 'HTMLElement'`。
**原因**：host 工程没有 DOM lib，类型谓词却引用了 DOM 全局类型；共享模块同时属于两个编译图。
**做法**：共享文件保留不依赖环境全局的运行时判定，DOM 类型谓词留在 client 工程。
给 host 增加 DOM lib 会放行错误的浏览器 API 使用，不是边界修复。
**依据（实测，2026-11-13；源码核对）**：当时 tsc 6.0.3 / 7.0.2 表现不同；
`src/list-scroll.ts:isElementNode` 与 `src/client/element-node.ts` 分离运行时判据和类型收窄。

#### 1.12 声明了 tsdown，不等于构建环境能找到它

**触发**：`npm run build:client` 报 `tsdown: command not found`。
**原因**：`package.json` 的声明不等于已安装；本仓库依赖从 checkout 现链。`scripts/build.sh` 现已链入 `node_modules/.bin/tsdown` 与 `node_modules/.bin/tsc`，但在跑过 `npm run build` 之前（或 checkout 缺少它们时）仍会找不到。
**做法**：干净目录先跑 `npm run build` 链入依赖与 `node_modules/.bin/tsdown`，再跑 `npm run build:client`；细节见 [可复现构建 §3](ops/build-reproducibility.md#3-干净目录复现)。
**依据（实测，2026-11-13 / 2026-12-09；源码核对）**：`scripts/build.sh` 的 `tsdown` 软链逻辑与 `tests/client-bundle.test.mjs` 的新鲜度守护。

#### 1.13 不可达兜底会把已成立的不变量伪装成可选状态

**触发**：同一值在多个调用点被转成 `string | undefined`，下游又为它补默认值；测试仍全绿。
**原因**：`settleFetch` 已提前返回失败与 304 分支，解析处必为成功结果，却另传可选 `baseUrl` 并写 `baseUrl ?? feedId`。
**做法**：在类型已收窄的位置直接使用 `result.finalUrl`；评审可选值时追问「哪个真实路径会产生 undefined」。
先证明分支不可达再删除，不能把「暂时想不到输入」当成证明。
**依据（源码核对）**：`src/refresh.ts:settleFetch` 的提前返回与解析调用；这是结构审阅项，测试全绿不足以评价该冗余设计。

### 二、测试与夹具

#### 2.1 假 React 夹具无法表达真实生命周期

**触发**：bundle 测试全绿，真机进正文页后快捷键失效。
**原因**：假 `useEffect` 忽略依赖数组、ref 共用桩节点，无法表达跨渲染闭包与真实挂载顺序。
**做法**：生命周期、焦点、事件路由用真实 React + jsdom 渲染真实 bundle；假 React 层只验证它能表达的契约。
**依据（实测）**：曾出现 175 条全绿而用户空格无响应；`tests/scroll-dom.test.mjs` 提供真实 DOM 层，具体缺陷见 §3.1。

#### 2.2 jsdom 不提供真实布局和图片网络行为

**触发**：滚动守卫直接返回，或图片相关用例无法观察加载和 HTTP 失败。
**原因**：jsdom 无布局引擎，几何值默认不可用；当前夹具的图片不加载资源，也没有原生 `ResizeObserver`。
**做法**：用受控几何与 observer 桩表达布局变化；图片用事件与 `complete` / `naturalWidth` 桩表达状态。
`pretendToBeVisual` 下的 rAF 不等于有布局；样式断言也不证明真实滚动动画或远端请求成功。
**依据（源码核对）**：`tests/scroll-dom.test.mjs` 的 `arm` / `ResizeObserver` 桩与图片用例；
动态高度、缓存图、网络策略分别见 §3.3、§3.5、§3.8。

#### 2.3 可选环境能力缺失与被测契约失败要分开

**触发**：checkout 有依赖，但 DOM 测试找不到 React / ReactDOM。
**原因**：依赖可能只在 pnpm store，不在测试文件可直接解析的路径上。
**做法**：夹具先解析依赖位置；既有可选 DOM 层仅在环境能力确实缺失时带原因 skip。
加载被测模块、导出提取或业务断言失败必须报错，不能也归为「缺依赖」。
**依据（源码核对）**：`tests/scroll-dom.test.mjs:loadStack`、`tests/keyboard-routing.test.mjs` 的环境解析与 skip 边界。

#### 2.4 假 hook 的缺口会让整组用例提前崩溃

**触发**：组件新增 `useRef` 后，整套假 React 用例报 `is not a function`。
**原因**：夹具没有提供组件实际调用的 hook，测试未走到业务断言。
**做法**：同步补齐假层能力；需要验证真实 hook 语义时转到 §2.1 的 DOM 层，而非继续扩大假实现。
**依据（实测；源码核对）**：历史 `useRef` 缺失事故；`tests/client-bundle.test.mjs` 的 React 桩。

#### 2.5 endpoint 桩的返回形状要与真实契约一致

**触发**：修改 `applyOverview` 后多条用例报读取 `undefined.filter`。
**原因**：桩的 `refresh` 分支返回简化计数，真实端点却返回完整 Overview；界面拿不到 `items`。
**做法**：先核对端点契约，修正桩件形状；不要在产品代码中增加容忍假数据的守卫。
**依据（实测；源码核对）**：纠正返回形状后故障消失；`src/endpoints.ts` 的 overview / refresh 声明、
`tests/scroll-dom.test.mjs:overviewStub`。派生数据的语义另见 §2.6。

#### 2.6 桩件既要守形状，也要守派生语义与真实关系

**触发**：多个桩都返回 `perFeedUnread`，却有的只给正未读源发键，界面上还看不出差异。
**原因**：桩按实现便利派生数据，而非按真实契约；类似问题也会发生在分页、标签关联等关系上。
**做法**：统一夹具口径并标明契约来源；每源账目的键域来自 feeds 表，先铺零再累加。
被测层本身负责的判据不要在桩里调用同一实现替它完成，否则接线错误仍可能全绿。
**依据（源码核对）**：`tests/client-bundle.test.mjs` / `tests/scroll-dom.test.mjs` 的 `overviewStub`、
`tests/item-page.test.mjs` 的独立关系建模；本条不把桩替代后的验证当成真实存储或宿主验证。

#### 2.7 修好「未应用」后，还要证明目标断言会失败

**触发**：变异锚点修对后，从「未应用」变成「幸存」。
**原因**：锚点问题与覆盖缺口是两件事；左栏用例若全在默认展开态运行，就观察不到「折叠后仍渲染」。
**做法**：先按 §1.4 唯一应用，再确认目标断言因预期缺陷失败；等价变异应论证后移除，而非硬补实现细节断言。
**依据（实测，2026-10-10）**：补折叠用例后变异翻红，摘掉该用例后同一变异不再被观察到。
入口：`tests/scroll-dom.test.mjs` 的「折叠左栏：容器整个从 DOM 消失」、`scripts/mutation/table.mjs`。

#### 2.7b 套件崩溃不等于变异被目标判据抓住

**触发**：汇总显示「被抓到」，实际整文件都因作用域外变量或语法错误崩溃。
**原因**：只以非零退出码当捕获信号，混淆了断言失败、加载失败与超时。
**做法**：看失败测试名与原因，确认它观察到目标缺陷；不能只看失败数量或要求输出中完全没有错误名。
合法变异可能本来就触发运行时异常，关键是目标断言是否仍执行、是否真的观察到预期行为。
**依据（实测；源码核对）**：旧变异曾因引用作用域外的 `urls` 被误记 caught；
当前 `scripts/mutation/suite.mjs:classify` 区分 crashed，`tests/mutation-runner.test.mjs` 守运行器结构。

修改分类器或新增 vm 加载点时，还需核对三个已踩过的边界：

- vm 指定产物 `filename`，否则栈帧只剩 `evalmachine.<anonymous>`，无法归属到被改文件。
- TAP 中的崩溃错误行与列 0 的日志 / jsdom 事件报错不同，不能只凭错误名单词分类。
- SyntaxError 的文件名可能在错误前的源码回显里，ReferenceError 则在后面的栈帧里。

具体匹配规则只维护在 `suite.mjs:classify`，不在这里复制窗口大小或正则。

#### 2.8 断言 jsdom 节点的存在性，先转布尔值

**触发**：预期的断言失败变成文件级 SIGKILL，日志里没有断言文案。
**原因**：`assert.equal(node, null)` 失败后会 inspect 整个 jsdom 元素，曾在循环引用与 getter 中耗尽时间。
**做法**：传标量，例如 `assert.equal(querySelector(selector) !== null, false, '折叠后应移除')`。
**依据（实测）**：同一变异修前约 31s 后被杀，改为布尔断言后约 400ms 带文案失败；
`tests/scroll-dom.test.mjs` 的「折叠左栏」用例。需要验证的是失败路径，而非只看基线通过。

#### 2.9 并发夹具不能用完成数量分配请求序号

**触发**：去掉写盘串行化后，用例仍全绿。
**原因**：用已落库数量取延迟序号，两个在飞请求会拿到同一序号，夹具根本没有制造后发先到。
**做法**：在请求进入时递增计数，再按该序号安排响应延迟；不能预先假设待验证的串行行为。
**依据（实测，2026-10-10）**：纠正计数位置后同一变异才翻红；
`tests/nav-persistence.test.mjs` 的「写盘串行化：前一次慢、后一次快时，最终的记忆是『后一次动作』」用例。

#### 2.10 串联守卫的负向输入要隔离目标条件

**触发**：删掉 ISO 时间合法性校验，游标负向用例仍全绿。
**原因**：坏输入早被字段数量或格式守卫拒绝，从未到达目标检查。
**做法**：每个独立拒绝条件都准备能穿过其余检查、只违反该条件的输入，例如结构合法但月份为 13 的游标。
覆盖目标是拒绝条件，不是凑足与守卫数量相等的用例数。
**依据（实测，2026-10-11）**：补独立的非法日期输入后变异翻红；
`tests/overview-paging.test.mjs` 的游标编解码与非法游标端点用例。

#### 2.11 React DOM 必须在 jsdom 全局就位后加载

**触发**：受控 input 报 `activeElement.attachEvent is not a function`，或 change 事件不更新值。
**原因**：React DOM 加载时检测 DOM 能力；先 require、后装 jsdom 全局，会把环境记成需要旧浏览器 polyfill。
**做法**：先建 JSDOM 并装 `window` / `document`，再加载 React / ReactDOM；受控输入以原生 setter 写值后派发对应事件。
**依据（实测；源码核对）**：`tests/scroll-dom.test.mjs:loadStack` / `mountReader`；
「文件夹管理：创建、改名、移动、删除二次确认与焦点恢复」用例。

#### 2.12 跨 realm 的对象同形，不代表原型相同

**触发**：strict assert 的 `deepEqual` 失败，actual 与 expected 的字段却看起来完全相同。
**原因**：vm 沙箱对象使用另一份 `Object.prototype`；原型比较也属于 strict 深比较。
**做法**：只验证数据投影时在测试 realm 重建对象；展开仅处理当前层，嵌套值按所测结构显式投影。
跨 realm 的 Error 同样不能直接用本 realm 的 `instanceof` 判断。
**依据（实测；源码核对）**：`tests/client-bundle.test.mjs` 的阅读偏好断言、`tests/feed-order-client.test.mjs` 的错误消息判定。

#### 2.13 固定 sleep 是同步点，删除它不等于完成提速

**触发**：把 sleep 换成一次宏任务后，套件变快却多条失败；并发下偶发提前断言。
**原因**：sleep 原来承载了等待提交 / 请求完成的职责；只让定时器队列也可能漏掉 React 的 MessageChannel 调度。
**做法**：业务状态用 `waitFor(pred)`，整体稳定用夹具 `settle()`；其同步需覆盖在飞请求、DOM 变化与两个任务源。
悬挂的长定时器另按 §2.16 接管，不能靠 `--test-force-exit` 隐藏句柄泄漏。
**依据（实测，2026-11-15；源码核对）**：只等宏任务曾使 12 条用例失败；
`tests/scroll-dom.test.mjs:waitFor` / `settle`、`tests/mutation-runner.test.mjs` 的「judge 套件不得退回固定 sleep」。

#### 2.14 测试进程退出 0，不代表目标用例执行过

**触发**：不存在的 `judgeTests` 名称得到 pass，或嵌套测试进程极快退出且没有用例输出。
**原因**：实测 Node 版本中，零命中的 pattern 会把文件本身算通过；继承测试上下文的子 runner 也可能被跳过。
**做法**：跑前核对 judge 文件里是否还有目标测试名，漂移时带原因回退整文件；过滤会作用到所有所选文件，见 §1.4b。
预算闸的子进程直接执行测试文件，并去掉 `NODE_TEST_CONTEXT`，避免递归 `node --test`。
**依据（实测；源码核对）**：零命中仍 `tests 1 / pass 1`，嵌套 runner 曾约 25ms 空转；
`scripts/mutation/worker.mjs:buildWorkerScript` 内的 `judgeSpec`、`tests/perf/mutation-judge-budget.test.mjs`。

#### 2.15 「现在减 N 小时」不能稳定造出今天的样本

**触发**：白天全绿的「今天」用例在凌晨失败。
**原因**：00:30 的一小时前属于昨天；自然日不是距今固定时长。
**做法**：从明确的本地年月日构造样本；日界、空列表和无日期归属交给可注入固定时钟的纯函数层。
DOM 层只守接线，跨时区与 DST 算术单独用指定 TZ 的子进程验证。
**依据（实测，2026-11-28；源码核对）**：`tests/today-divider.test.mjs` 使用固定 `todayFrom`，
`tests/scroll-dom.test.mjs` 的 `todayAt`、`tests/display-window.test.mjs` 的 DST 用例。

#### 2.16 长定时器要接管生命周期，而非只枚举某个毫秒值

**触发**：用例体很短，进程却在结束时空等数秒；通知功能新增后同类问题复发。
**原因**：撤销窗口曾单独捕获 5000ms，新增 10000ms 通知仍真实排程，node:test 要等事件循环排空。
**做法**：夹具捕获长窗口而不真实排程，并显式验证武装次数、时长和到期行为；去抖 / 慢加载等短延迟仍按测试目的执行。
撤销窗口保留定向捕获，通知等长窗口复用 `captureLongTimers()` 的阈值策略；不能把默认阈值理解为自动覆盖所有定时器。
**依据（实测，2026-11-30；源码核对）**：当时 7 个文件合计墙钟由 83.7s 降至 13.7s；
`tests/helpers/timer-capture.mjs:captureLongTimers`、`tests/notices.test.mjs` 的通知计时用例、
`tests/perf/mutation-judge-budget.test.mjs` 的墙钟预算与 `tests/mutation-runner.test.mjs` 的接入检查。

#### 2.17 超时上限要计入变异失败路径的重复成本

**触发**：正常用例仅需几毫秒，广谱变异却单条耗时数十秒。
**原因**：界面被改坏后，每个失败用例都把显式等待上限走满；只改默认上限无法改变调用点的显式值。
**做法**：按正常负载余量与失败次数共同定上限，区分冷启动与普通状态等待；调整后复跑并发稳定性及目标变异。
**依据（实测，2026-11-30）**：显式 900ms 降至 300ms、保留冷启动余量后，4 条广谱变异合计由 276s 降至 115s；
当轮两个 DOM 文件各连续 10 轮无 flake。当前等待值以测试夹具为准，历史数字不是固定预算。

#### 2.18 用 toggle 键「进入某页」的测试辅助，行为一变就双重切换

**触发**：返回目标或默认落点一改，一串原本绿的用例变成挂起 / 超时，而不是断言失败。
**原因**：辅助函数用 `F`（toggle）进入订阅页且不判当前视图；用例中途已经停在订阅页时，再按一次 `F` 会弹栈回列表，
`waitFor(view === 'feeds')` 永远等不到，失败点还离真正的改动很远。
**做法**：进入某页的辅助先判当前视图（`if (view !== 'feeds') press('F')`）再等目标；行为改动后跑整个文件，不只跑新增用例。
**依据（实测，2026-12-03）**：探索的返回目标从 `list` 改成 `feeds` 后，`tests/explore-view-dom.test.mjs` 的 `openFeeds` 在同一用例的第二段发生双重切换。

## 运行时与数据陷阱

### 三、客户端与 React

#### 3.1 长驻监听器不能读取过期闭包状态

**触发**：列表页空格有效，进入正文后空格 / n / p 全部无动作。
**原因**：document 监听器未随滚动容器 state 更新而重注册，闭包一直读到旧的 null。
**做法**：按键时按统一标记查询当前容器，或通过稳定 ref 读取；若选择依赖重注册，也要保证依赖完整。
问题是旧值，不是 useState 本身；已在依赖数组内的 root 不必无依据地改成现取。
**依据（实测；源码核对）**：用户曾复现换视图后的快捷键失效；
`src/client/keyboard-routing.ts` 的 `focusScrollBox`、`src/list-scroll.ts:scrollSelectorFor`、`tests/scroll-dom.test.mjs`。

#### 3.2 节点判定不能依赖恰好存在的环境全局

**触发**：快捷键处理器在 `instanceof HTMLElement` 处抛错，表现为按键静默无效。
**原因**：bundle 所在 realm 不一定有该全局构造器；跨 realm 的 instanceof 也未必成立。
**做法**：元素判定复用节点形状检查；确需窗口能力时取节点所属 document 的 window。
**依据（实测；源码核对）**：移除环境全局后曾复现按键无效；
`src/list-scroll.ts:isElementNode`、`src/client/element-node.ts`、`tests/keyboard-routing.test.mjs`。

#### 3.3 一次滚到底，不能保证图片加载后仍在底部

**触发**：新文章首次点到底按钮还差一段，回顶再到底就正常。
**原因**：无固有尺寸的懒加载图在滚动后撑高内容，原 scrollHeight 已失效。
**做法**：到底按钮表达持续贴底意图，观察正文内容层尺寸变化；用户滚走、回顶或换篇即解除。
不要观察固定高度的滚动容器，也不要把贴底意图扩到空格 / n / p 的增量滚动。
**依据（实测；源码核对）**：用户复现首次到底偏差；`src/client/article-pane.tsx:ArticleView` 的 `pinnedRef` / ResizeObserver，
`tests/scroll-dom.test.mjs` 的内容增高用例。

#### 3.5 图片可能先完成加载，后装状态观察

**触发**：缓存命中的图片一直显示载入中。
**原因**：只监听一次性的 load / error，无法补回观察前已经完成的状态。
**做法**：DOM 提交后通过 ref 补读 `complete`，再以 `naturalWidth > 0` 区分成功与失败；state 初值读不到尚未就位的 ref。
夹具在 `HTMLImageElement.prototype` 上设置补判条件后必须还原，避免污染同实例的其他用例。
**依据（源码核对）**：`src/client/article-pane.tsx:ArticleImage`；
`tests/scroll-dom.test.mjs` 的图片事件与 complete 补判用例，资源模拟边界见 §2.2。

#### 3.6 跨文章复用裸下标 key，会保留上一组件的局部状态

**触发**：两篇文章连续渲染同位置图片时，后者可能沿用前者的已加载状态。
**原因**：裸 index 不表达文章身份，React 可复用同一个组件实例。
**做法**：正文块 key 包含 `article.itemId` 与块下标，使组件生命周期与文章身份一致。
**依据（源码核对）**：`src/client/article-pane.tsx:ArticleView` 内的 `blockKeyOf`。
**验证边界（实测）**：原 DOM 夹具换篇会先提交空 blocks，已把旧组件卸载；当时两种 key 都通过，
所以仅凭「换篇后图片复位」用例不能声称该 key 判定已被保护。

#### 3.7 断言目标性质，而非看起来相关的属性

**触发**：用 `[tabindex]` 拒绝可聚焦提示，却误杀不在 Tab 序里的 `<span tabIndex={-1}>`。
**原因**：有属性、不在 Tab 序、具有原生空格激活语义，是不同性质。
**做法**：分别验证 Tab 可达性与原生交互元素边界；保留正确形态的正例，例如 span 的负 tabIndex。
事件派发到被测元素本身，观察滚动等业务后果，而非只断 `defaultPrevented`。
**依据（实测，2026-11-21；源码核对）**：span / span(-1) 合格，button / button(-1) 不合格；
`tests/scroll-dom.test.mjs` 的「折叠提示不在 Tab 序里」与「折叠提示不抢空格」。

#### 3.8 网络策略改变要验证真实请求，DOM 模拟看不到图床 403

**触发**：加 `no-referrer` 后真机图片失败，DOM 与变异测试却全绿。
**原因**：少数派图床当时拒绝空 Referer；jsdom 图片不发请求，手工 load / error 只验证 UI 状态机。
**做法**：网络 / 隐私策略先确认实际泄漏内容，再对代表性真实站点做请求对照；静态策略断言只防已知回归，不证明远端兼容性。
当前正文图和灯箱使用同一来源策略常量，不按未经验证的域名扩规则。
**依据（实测，2026-11-21）**：浏览器 UA 请求 `cdnfile.sspai.com`，空 Referer 为 403、仅 origin 为 200；
当时本机缓存坏图率从 30.5% 升至 78.9%，恢复策略后回到 30.5%。这些比例只代表当时样本。
`icon.solidot.org` / `icon.zhiding.cn` 当时已有失败，不应归为新增回归。
**源码核对**：`src/client/article-pane.tsx:ARTICLE_IMAGE_REFERRER_POLICY`；
`tests/scroll-dom.test.mjs` / `tests/client-bundle.test.mjs` 的 referrer 策略用例。

#### 3.9 把导航光标与已生效范围合成一个状态，会篡改交互契约

**触发**：左栏移动一行就改变右栏，打开键反而只剩取消效果。
**原因**：第一版让 `navSelection` 同时表示光标与生效视图，测试还把缺少独立光标的实现写成预期。
**做法**：从规格区分状态职责；移动光标的判据同时验证生效范围、条目选中与可见集合不变。
具体键位与产品规则只维护在功能规格，不在这里复述。
**依据（源码核对）**：`tests/nav-selection.test.mjs` 的 `moveNavCursor` 用例与 `tests/scroll-dom.test.mjs` 的「移动光标不改变右栏」。

#### 3.10 行内样式会压过样式表的 `:hover`

**触发**：样式表里写了 `.x:hover { color: … }`，鼠标移上去却不变色。
**原因**：内联 `style.color` 的优先级高于任何样式表选择器（含 `:hover`），除非 `!important` —— 而 `!important` 会让下一个人更难改。
**做法**：可交互态（`color` / `background` / `border-color`）只写在样式表；组件内联只留尺寸与布局。
测试断「内联 color 为空 + 样式表含基色与 hover 规则」，不要断 `getComputedStyle`（jsdom 不解 `var()`）。
**依据（源码核对，2026-12-03 评审）**：R16 02 的 `FOLDER_TOGGLE_STYLE` 内联 `color` 让 `.dsh-rss-folder-toggle:hover` 失效；
修复 `11b8a46`（`src/client/feed-nav.tsx` + `src/client/index.tsx`），断言在 `tests/scroll-dom.test.mjs`。

### 四、宿主与平台

#### 4.1 宿主快捷键注册器不接受阅读器的裸键

**触发**：把 j / k 等绑定迁到 `ctx.shortcuts`，注册阶段就使 client 装载失败。
**原因**：已验证宿主版本的快捷键配置要求非 shift 的修饰键，与阅读器裸键契约不兼容。
**做法**：保留阅读器自己的 document 路由及面板可见性、输入与弹层守卫；不能直接替换注册入口。
**依据（实测，2026-10-06；源码核对）**：裸键注册曾炸掉 client 半；`src/client/keyboard-routing.ts:routeKey`。
**边界**：面板可见且焦点不在输入区时，document 监听仍可能接管其他区域的裸键。

#### 4.2 侧栏入口 id 必须有同名 main 座位

**触发**：侧栏图标已出现，点选时却抛错。
**原因**：`sidebar.panellist` 只声明入口；没有对应 main 项，不能靠它隐式开右栏。
**做法**：入口 id 与 main key 对齐，不用转发器假装另一种座位。
**依据（实测；源码核对）**：右栏转发曾无效；`src/client/index.tsx` 的座位注册，
`tests/client-bundle.test.mjs` 的「注册侧栏图标与主面板，且二者 id 一致」。

#### 4.3 single 徽标座位的默认优先级可能已被占用

**触发**：注册 `sidebar.toggle.badge` 时抛冲突，client 半无法装载。
**原因**：已验证宿主中官方更新提示占默认优先级；同 cell 同优先级注册会冲突，渲染选择较低优先级项。
**做法**：本插件用显式 `priority: -1`；接受桌面端会取代官方更新提示点的代价。
**依据（实测；源码核对）**：`src/client/index.tsx` 的徽标注册；
`tests/client-bundle.test.mjs` 的「徽标必须用非默认优先级注册」。宿主升级时应重新核对槽位契约。

#### 4.4 能拿到 RPC 对象，不代表它以本插件的依赖上下文执行

**触发**：`ctx.connection.rpc.handle` 内访问 webServer 报 `without inject`。
**原因**：当时 owner 绑定到 connection 插件的 ctx，而非声明了 webServer 依赖的本插件。
**做法**：使用插件声明依赖的 HTTP 路由，由 WebServer 按路由的 `auth` 策略（本插件注册为
`required`）复用宿主 Host / Origin 与浏览器鉴权；0.3.0 起不再手工调 connection。
**依据（实测；源码核对）**：`src/index.ts:apply` 的 `/rss-reader-api` 注册与 `auth` 声明。

#### 4.5 导出 Config 与运行时解析是两道不同边界

**触发**：注入后配置字段为 undefined，超时或清理参数异常。
**原因**：入口漏导出 schema，宿主 / 注入器无法按 Config 补默认值。
**做法**：保留 `Config` 导出；apply 的配置解析是运行时边界检查，不能代替宿主所需导出。
**依据（实测；源码核对）**：历史注入配置缺默认值事故；`src/index.ts` 的导出与 apply 配置解析、`src/config.ts:Config`。

#### 4.6 热重载要等待上一代资源释放，关闭失败必须留痕

**触发**：新一代注册撞 `duplicate prefix route`，或数据库仍被上一代在飞操作使用。
**原因**：旧路由未释放、异步任务尚未落定，或 disposer 把关闭动作丢到生命周期之外。
**做法**：释放顺序跟随实际在飞任务；当前 SQLite 路径先取消并等待这一代工作，再关库。
遇到遗留路由先核对注入器工具 schema，再用清路由 / 重装或重启恢复，插件内不假设有公开注销接口。
**依据（实测；源码核对）**：遗留路由冲突曾发生；`src/lifecycle.ts:stop` 与
`tests/teardown-race.test.mjs` 守数据库关闭前的等待。旧存储域句柄接管机制已退出，不是当前恢复步骤。

#### 4.7 注入默认配置不能代替持久化订阅

**触发**：依赖注入 Config 保存订阅，重新注入后只得到默认值。
**原因**：已验证注入器用空配置创建实例，schema 默认值并非用户订阅真相。
**做法**：持久化数据按各自存储归属读取；当前归属见 `AGENTS.md` 与架构文档，不另建配置来源。
**依据（源码核对）**：`src/lifecycle.ts` 的订阅读写与 `src/storage/config-file.ts`。

#### 4.9 落盘规模变化后，要重审原有架构前提

**触发**：整份载入、整份重写的存储域在大条目量下出现明显延迟与反复全表扫描。
**原因**：「交给存储设施」的旧约定隐含了数据规模足够小；历史 10 万条目实验中，单源 500 条标读曾耗时 4.1s。
**做法**：按规模与操作成本选择存储边界；本插件已切到自持 SQLite，schema 模块不再声明落盘方案。
删除旧依赖前应检查完整编译图，并用干净构建排除父目录残留依赖的掩盖，不能只看生产入口是否调用。
**依据（实测；源码核对）**：上述延迟来自历史规模实验；当前 `src/storage/db.ts` 持有自持库 DDL，
`src/domain.ts` / `src/store.ts` 已无旧存储域适配器与 import，构建依赖现状见
[可复现构建 §6](ops/build-reproducibility.md#6-一个曾经容易误删的条目2026-12-01-已消除)。

#### 4.10 手写 ctx 桩会掩盖 inject 漏声明

**触发**：工具单测全绿，活体宿主一个工具都没有注册。
**原因**：`tools` 未进 inject，产品代码取不到就 return；手写 ctx 却直接塞了 tools 桩。
**做法**：必需服务显式声明并直接使用；装载夹具与真实依赖声明对齐，活体检查注册与卸载后的工具面。
**依据（实测，2026-11-13；源码核对）**：补声明后工具数按注册 / 卸载变化；`src/index.ts:inject` / `apply`。

#### 4.11 reload 的返回清单不是新代码已运行的证据

**触发**：修好源码并构建后仍运行旧工具，reload 却返回装配清单。
**原因**：历史出现预检失败保留旧代；另一次把 reload 的 `match` 错写成 `package`，没有真正触发重载。
**做法**：调用前核对工具 schema；以 reload 日志与活体行为验证新代生效。
历史工具参数为 reload / uninject 的 `match`、inject 的 `dir`；必要时卸载再注入，但不能把返回清单当成功判据。
**依据（实测，2026-11-13）**：强制重装后工具面才更新；当时错误参数调用没有对应 `reload match=…` 日志。

**自动 watch 的另一风险（实测记录与猜测分开）**：同日 build 后出现自动 reload 日志，真实库版本已升至 3；
「该 watch 调用了迁移」是当时的因果推断（猜测），不是一次独立跟踪验证。
涉及 schema / migration 时，应在任何可能触发 watch 的源码或产物变更前按
[备份与恢复](ops/backup-restore.md) 准备回滚点；宿主已更新也不证明 client bundle 同代生效。

#### 4.12 iframe 沙箱的功能与隔离约束不能靠放宽权限两全

**触发**：希望在阅读器里直接展示原站，但严格沙箱下现代站点只剩裸 HTML。
**原因**：原站依赖脚本；放宽沙箱又会改变发布者内容在宿主页面内的信任边界。
**做法**：按功能规格保留抽取视图与外部打开入口，不把兼容性故障修成宿主隔离退化。
**依据（实测；源码核对）**：历史少数派页面的严格沙箱试验；
`tests/client-bundle.test.mjs` 的「客户端不得再内嵌原站页面」。

#### 4.13 宿主移除 API 后，手写通道会被外壳兜成 HTTP 400

**触发**：DSH 升级到 0.3.0 后打开阅读器，面板显示 `HTTP 400`，插件自己的日志无任何记录。
**原因**：0.3.0 移除了 `ctx.connection.requestRejection`（改为 WebServer 按路由 `auth` 统一准入）；
插件 handler 首行调用该方法抛 TypeError，被 `webServer` 最外层兜底应答 400
（`packages/host/webserver/src/index.ts:661` 的 listener catch），插件自己的 200 信封根本没写出。
**做法**：原始路由注册声明 `auth: 'required'`，准入交给 WebServer；handler 不读 connection，
只做方法 / body / 信封。升级先跑 `docs/upgrade-guide` 对应版本段，并核对用到的服务 API。
**依据（源码核对；实测）**：`HostConnectionHandle`（`packages/client/connection/src/rpc.ts:229`）只剩
`admit`，没有 `requestRejection`；`tests/route-auth.test.mjs` 用 0.3.0 形状的 ctx 复现并钉住新契约。

### 五、数据与解析

#### 5.1 源给的 guid 会变化，稳定身份不能只依赖单个外部字段

**触发**：同源同链接出现两条，一条已读、一条未读，计数虚高。
**原因**：真实源曾改变 guid、永久链接或 Atom entry id 写法；依据变化会把同一篇派生为新 id。
**做法**：候选身份结合已知索引与旁证认回；已落库分叉用幂等修复合并并保留用户状态。
撞车退级后不能再使用同一个冲突源 id；跨源同链接与同源分叉也不能混为一谈。
**依据（实测；源码核对）**：历史本机 162 条里有 40 组重复；
`src/feed/item-id.ts:resolveItemIds`、`src/identity-repair.ts:repairIdentities`、`src/lifecycle.ts:start`，
`tests/identity.test.mjs` 的分叉回归、状态保留与幂等用例。

#### 5.2 去重窗口与保留量是两个不同生命周期

**触发**：老条目被裁掉后，再次抓取又变成新未读。
**原因**：去重 id 窗口跟着条目保留量一起截短，丢失了「见过它」的记忆。
**做法**：去重窗口独立于 items 保留量；具体容量从配置读取，不在经验里复制默认值。
**依据（源码核对）**：`tests/refresh.test.mjs` 的「去重窗口与保留量解耦：条目被裁掉后不得重新抓成新条目」。

#### 5.3 摘要优先会丢全文，抽取升级还要同步缓存判定

**触发**：源里有长正文却只显示摘要，或升级抽取后始终读到旧块。
**原因**：固定选 description 而忽略更完整的 content；缓存版本又与抽取逻辑分离，未随逻辑更新。
**做法**：按去标签后的文本量选更完整候选；抽取器修订与逻辑同处维护，缓存命中检查修订。
**依据（实测；源码核对）**：GitHub Blog 历史 10 条正文量从 2,346 增至 127,522 字符；
`src/feed/parse.ts:fullest`、`src/article.ts:EXTRACTOR_REVISION`、
`tests/reading-progress.test.mjs` 的「旧修订号的缓存被判过期」用例。

#### 5.4 正文噪声先收窄容器，不能逐张猜 URL

**触发**：正文混入站点头像、页脚二维码。
**原因**：在整页抽块，装饰图与正文图未必有可区分的 URL 特征。
**做法**：先按文本量、非链接占比等结构特征选择正文容器，再抽块；保留无法识别时的既有回退行为。
按站点清文末推荐的验证缺口见「待验证」。
**依据（实测；源码核对）**：少数派样本图片块 28→18、爱范儿 30→23，正文段落保留；
`src/article.ts:pickContentRoot`、`tests/article.test.mjs` 的正文容器用例。

#### 5.5 XML 解析默认值不保证 HTML 实体已解码

**触发**：数字字符引用如 `&#8217;` 原样进入正文。
**原因**：所用 fast-xml-parser 的默认实体处理不满足 feed 文本需求。
**做法**：保留解析器的 `htmlEntities: true`，用实体样本验证输出文本。
**依据（实测；源码核对）**：`src/feed/parse.ts` 的 parser 配置与 `tests/parse.test.mjs` 的实体用例。

#### 5.6 图片 src 可能只是占位符，候选选择仍要守协议边界

**触发**：抽到占位图 / 1×1 gif，漏掉真实正文图。
**原因**：真实站点把地址放在懒加载属性或 srcset，src 不一定是最终资源。
**做法**：按 `pickImageUrl` 的已验证优先级选择候选，仅接受 http / https；不因资源看似是图片就放行其他协议。
**依据（源码核对）**：`src/article.ts:pickImageUrl`、`tests/article.test.mjs` 的懒加载与 srcset 用例。
图片无固有尺寸造成的滚动问题另见 §3.3。

#### 5.7 分批识别正文块后，要按原文位置重建顺序

**触发**：段落被挤到末尾，图片集中到前面。
**原因**：按块类型分批处理时直接入列，保存的是处理顺序而不是文档顺序。
**做法**：识别阶段保留位置或占位信息，最终按原文顺序重建块序列。
**依据（实测；源码核对）**：历史块乱序事故；`src/article.ts:collectBlocks`、`tests/article.test.mjs` 的顺序用例。

#### 5.7b 保护 pass 的占位符不能进入用户文本

**触发**：`<li>文字<pre>code</pre></li>` 的列表文本出现 `\u0000B0\u0000`。
**原因**：pre 先被换成占位符，后续列表 pass 再把它当普通文本提取，污染显示、搜索与统计。
**做法**：提取父块文本时把内部占位符当硬边界，分隔并丢弃；协议只服务于块重建，不进入文本投影。
**依据（实测，2026-11-21；源码核对）**：`src/article.ts:collectBlocks`；
`tests/article.test.mjs` 的嵌套列表用例、变异「inline-占位符当普通文本」。

#### 5.7c 整块重写不能只保留标签里自己认识的那一种内容

**触发**：figure 中的 table / pre 静默消失，混有 img 时也只剩图片。
**原因**：figure pass 把整个容器替换成首个 img，丢弃了其余 inner 内容。
**做法**：保留可识别的图片及表格 / 代码区域的文档顺序，交给对应 pass 处理；不要复制另一套表格解析。
**依据（实测，2026-11-21；源码核对）**：`tests/article.test.mjs` 的 figure 三形态用例，
`src/article.ts:collectBlocks`、变异「figure-吞掉表格」。

#### 5.8 陈旧度调度要轮转失败尝试，而非只记成功

**触发**：永久失败源数达到每轮上限 K 后，所有健康源停止刷新。
**原因**：失败源拿不到成功时间，永远排在「无限陈旧」端，占满每轮窗口。
**做法**：调度按最后尝试时间轮转，成功 / 304 / 失败都写入；保留成功时间原有的 UI 语义。
排序规则的纯函数测试不能代替「失败分支真的写时间」的装配测试。
**依据（实测；源码核对）**：3 源、1 个恒 500、K=1 时，修复后请求顺序为 broken→1→2→broken；
`src/refresh.ts:selectStalestFeeds` / `settleFetch`、`tests/refresh.test.mjs` 的「永久失败的源不得饿死健康源」
与「真装配：1 个源恒 500 时」用例。

## 协作与文档陷阱

### 六、并行开发与文档治理

#### 6.1 并行票据会话在集成分支留下未提交文档，会把后续合并卡死

**触发**：合并子代理停在工作区不干净，父代理以为那只是「小改动」。
**原因**：多个 worktree 同时改 `README.md` / `docs/pitfalls.md` 这类共享文档，又没有归属约定；
写的人不在场提交，下一个人看到的就是未提交 diff。
**做法**：每票收尾必须提交，或 `git stash` 并在票里记 stash id / 分支；合并前先 `git status --short`。
「工作区不干净就停」是对的 —— 不要用 `checkout --` / `--force` 绕过。
**依据（实测，2026-12-02）**：merge-03 因 `README.md` / `docs/pitfalls.md` 未提交而拒绝合并；用户确认后 `git stash` 再合入（会话 c0690556）。

#### 6.2 变异表按域追加，别把所有票都堆在表尾

**触发**：并行分支合并时 `scripts/mutation/table.mjs` 冲突，且冲突块互相不认识。
**原因**：所有新增条目都追加在文件末尾，Git 只能看到同一位置的并发插入。
**做法**：在对应小节（如「R16 03：有界返回栈」）内部按主题插入；表尾只留给真正的新章节。
**依据（实测，2026-12-02）**：r16-04 的合并报告「冲突仅 `scripts/mutation/table.mjs`（双方各自在表尾追加）」。

#### 6.3 文档重组会静默丢条目：先 diff 条目清单，再改结构

**触发**：一次「只重排」的文档 commit 让若干历史经验消失，几个月后没人知道它存在过。
**原因**：按标题手工搬移时，删除与合并无法被结构检查发现；commit message 写「内容保留」也没有验证。
**做法**：重组前导出旧标题清单，重组后逐条对照；合并条目在 commit 正文写「X 并入 Y」，删除要写明删了什么。
**依据（实测，2026-12-03 审查）**：`55690f4` 把本文件从 63 条重组为 61 条，旧 §4.8（`storageDomain` 约束）整条消失、
旧 §1.8（验证按轮跑）被删，而 commit message 声称内容保留。

#### 6.4 GUI 走查不能靠 agent 自动完成（沙箱 + token URL）

**触发**：票要求「真机走查」，agent 却报告「已验」，实际只有 jsdom。
**原因**：`workspace-write` 下 playwright-cli 写不了 `~/Library/Caches/ms-playwright`（EPERM）；
Web GUI 需要 `dsh web` 启动时打印的 token URL，自动化拿不到；headless Chrome 还会 `Target crashed`。
**做法**：GUI 项留给人，票保持 `ready-for-human` 且勾选项不勾；agent 只给行为层证据（真 DOM + 真实 bundle）。
**依据（实测，2026-12-02/03）**：票据 07 的阻塞记录；用户 2026-12-03 真机走查产出票据 08。

#### 6.5 改了行为只改代码，版本化文档会立刻变成反话

**触发**：返回目标、快捷键、按钮这类用户可见行为一改，README / GLOSSARY / feature-status 里还是旧说法。
**原因**：测试只守代码，文档没有判据；改行为的 diff 里也看不到文档。
**做法**：行为改动的收尾清单加一步 —— grep 关键词（`返回列表` / `返回订阅` / `试读` / `清栈` / `n/p` / `↗`），
逐个文件改或标废弃；新行为写进 ADR / spec，版本化文档只留结论与链接。
**依据（实测，2026-12-03）**：R16 08 改探索返回后，`README.md` 两处仍在说「探索返回落在列表」；本轮修正，审计见 `.scratch/r16-reader-ux/doc-drift-audit.md`。

## 七、待验证与已知边界

### 待验证：取得样本后再决定是否扩规则

- **同篇重抓后的图片组覆盖**：当前源码中重试抓取按钮只在无正文图片的 fallback 态出现，
  已展开组序号随非空 blocks 重排的路径尚不可达（源码核对：`src/client/article-pane.tsx:ArticleView` 的 `bodyState` / `onRetry`）。
  将来新增正文态刷新入口时，先复现覆盖漂移；优先考虑重抓成功后清空覆盖，而非为序号添加无样本防护。
- **表格 style 对齐与 colgroup**：当前只认 align 属性（源码核对：`src/article.ts` 的表格解析）。
  尚无需要扩展的真实站点样本；遇到对齐丢失时先保存原 HTML，再决定支持哪种表达。
- **正文缓存的磁盘开销**：runs 的 2–6 倍增幅来自合成夹具，不是真机升级后的结论。
  历史真机基线为 60 篇、202,069 可见字符、642,436 字节，即 3.18 字节 / 可见字符（实测，2026-11-21 记录）。
  复测以 texts.body 的 UTF-8 字节总数除以 `articleCharsOf` 可见字符总数；不要把增幅倍数与字节 / 字符比值混用。
- **非 US 布局与中文输入法的问号键**：当前按 `event.key === '?'` 匹配（源码核对：`src/keys.ts`）。
  待真机检查全角模式下 shift+/ 的 key；帮助按钮是独立入口，出现样本后再评估物理键兜底。
- **刷新并发与每轮源数的默认值**：当前值是历史起点，不是已测最优值。
  真机采样方案只维护在 `src/config.ts:Config` 的 `refreshConcurrency` 注释；
  尚未取得同机真实源的并发 / 墙钟 / 超时对照数据，不能照抄规格建议区间当测量结果。
- **按站点剔除文末推荐**：正文容器之外仍可能有推荐内容，但样本与拒绝判据不足。
  取得真实页面并证明正文不受损后再扩规则，不能仅凭路径或 class 印象增加特例。
- **段落里的行内 Markdown 标记**：导出只对 `p` 块的**行首**块级标记做最小转义（标题 / 引用 / 列表），
  行内 `*` / `_` 等按原样保留。真实样本里未遇到需要转义的行内标记，遇到再扩规则
  （源码核对：`src/article-markdown.ts:paragraphOf`）。

### 已知边界：不是待补样本的推测

- **内网源信任不跨重定向传播**（源码核对）：`src/feed/fetch.ts:fetchFeed` 的 `trustedTarget`
  只用于首个请求，后续目标重新接受地址策略检查；不能把跳转失败误改成整条链都可信。
- **旧 paragraphs 仍有兼容读入口**（源码核对）：`src/domain.ts:articleRecordSchema` / `normalizeLegacyArticle`，
  `src/client/article-pane.tsx:ArticleView`；对应写入拒绝与转换测试在 `tests/store-sqlite.test.mjs` / `tests/domain.test.mjs`。
  旧存储域的版本握手与 backup-and-skip 已不是保留它的理由，删除兼容面需另查实际数据与消费者。

### 已决定不做：触发条件变化时再评估

- **平滑滚动动效**：产品选择暂不做。若重启，先处理与现有 scrollTop 写入入口的竞争、可中断性与 reduced-motion，
  不把 jsdom 缺少原生滚动能力当成浏览器必须手写动画的理由。
- **DNS rebinding 的 TOCTOU**：现有预检与实际连接之间仍有时间差（源码核对：`src/feed/fetch.ts` 的 DNS 检查与 fetch 分离）。
  绑定校验地址与实际连接需要调整传输层；既有决定未引入自定义 dispatcher，这个风险尚未封闭。
