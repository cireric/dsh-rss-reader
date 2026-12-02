/**
 * 键盘映射的单测：钉住「标签怎么写、键就该怎么认」。
 * 起因是一次真实故障——按钮标签写“（R）”，实现却只认 shift+R，用户按小写 r 毫无反应。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolveReaderKey, READER_KEY_HELP, READER_HELP_SCOPE_LABEL } from '../lib/keys.js'

test('键位：r 刷新计数；w/W 已空出且不得被偷偷接管（2026-10-08）', () => {
  // 2026-10-08 改键：r 归还给「刷新未读计数」（规格 §5 不变量 8），视图切换移到 w/W。
  // 标签（article-pane 的「（W）」）已同步改，免得又出现「标签与实现各说各话」。
  assert.equal(resolveReaderKey('r'), 'refreshCount')
  assert.equal(resolveReaderKey('R'), 'refreshCount')
  // w/W 于 2026-10-08 空出：原站视图（iframe）整条路径已删除。留空的键必须如实解析成 none ——
  // 谁想重新占用它，就得先在这条断言上留下痕迹（这是「键位不被偷偷改派」的守护）。
  assert.equal(resolveReaderKey('w'), 'none')
  assert.equal(resolveReaderKey('W'), 'none')
})

test('v 与 V 是刻意区分的一对：外部浏览器 vs 阅读器内读正文', () => {
  assert.equal(resolveReaderKey('v'), 'openExternal')
  assert.equal(resolveReaderKey('V'), 'openArticle')
})

test('核心导航与 GR 约定', () => {
  assert.equal(resolveReaderKey('j'), 'next')
  assert.equal(resolveReaderKey('k'), 'prev')
  assert.equal(resolveReaderKey('o'), 'expand')
  assert.equal(resolveReaderKey('s'), 'star')
  assert.equal(resolveReaderKey('m'), 'toggleRead')
  assert.equal(resolveReaderKey('Escape'), 'back')
  // 2026-11-21 用户拍板：A 只认大写字符（shift+a 产生的就是它）—— 小写 a 不绑。
  // 帮助表与 README 按同一口径写「A」（与 V 同一写法），所以标签与实现不再各说各话。
  // 这不影响「按 A 无反应」那轮修复的其余部分（确认框、焦点归还、宿主范围求值都还在）。
  assert.equal(resolveReaderKey('A'), 'markAll')
  assert.equal(resolveReaderKey('A', true), 'markAll', '真实浏览器按下的就是大写 A')
  assert.equal(resolveReaderKey('a'), 'none', '小写 a 不得触发（2026-11-21 决策）')
})

test('n/p 列表只移动、不展开不标读；正文才是滚动视野（R16 D4）', () => {
  assert.equal(resolveReaderKey('n'), 'scanNext')
  assert.equal(resolveReaderKey('p'), 'scanPrev')
  // 关键：n/p 与 j/k 必须是不同的动作，否则「只移动不打开」这个能力就没了
  assert.notEqual(resolveReaderKey('n'), resolveReaderKey('j'))
  assert.notEqual(resolveReaderKey('p'), resolveReaderKey('k'))
  // 2026-10-10 用户拍板 A 方案：大写 N/P 由「一律不绑」改为 GR 的导航键（§3.8 第 209 行）。
  // 这两条断言原来写的是 N/P === 'none'，改派是键位决策的直接结果、不是放宽 ——
  // 真正的风险（shift+n 抢走小写 n 的移动语义）由下面「小写 n/p 不被抢占」那条继续看着。
  assert.equal(resolveReaderKey('N'), 'navNext')
  assert.equal(resolveReaderKey('P'), 'navPrev')
})

test('空格翻页：必须用 shift 标志分辨方向（空格本身大小写不敏感）', () => {
  assert.equal(resolveReaderKey(' '), 'pageDown', '空格应当向下翻页')
  assert.equal(resolveReaderKey(' ', true), 'pageUp', 'shift+空格应当向上翻页')
})

test('半页：d 向下、shift+d 向上（u 于 2026-10-10 归还 GR 原义）', () => {
  assert.equal(resolveReaderKey('d'), 'halfPageDown', 'd 向下半页不变')
  // 2026-10-10 用户拍板 A 方案：u 归还 GR 原义「订阅列表显隐」（GR spec §3.8 第 250 行），
  // 原本由 u 承担的上半页改由 shift+d 接盘（d 向下不变，上/下同键最省记忆）。
  // ⚠️ 「u 应当向上翻半页」是本轮被改派的既有断言；改派是决策的直接结果，不是放宽。
  assert.equal(resolveReaderKey('u'), 'toggleNav', 'u 现在是左栏显隐')
  assert.equal(resolveReaderKey('d', true), 'halfPageUp', 'shift+d 接盘向上半页')
  // 真实浏览器按 shift+d 给的是大写 'D'（不是小写 + shift 标志）——只认 ('d', true) 会让真机上
  // shift+d 静默无反应，正是「标签写着 R、实现只认 shift+R」那类缺陷（见 keys.ts 头部注释）。
  assert.equal(resolveReaderKey('D', true), 'halfPageUp', '真机上 shift+d 给的是大写 D')
  // 不带 shift 的大写只可能来自 CapsLock：仍不做事（沿用本条原有的误触约定）；
  // U 不再有绑定（u 已改归左栏显隐，大写不需要第二个入口）。
  assert.equal(resolveReaderKey('D'), 'none')
  assert.equal(resolveReaderKey('U'), 'none')
  // 半页若与整页解析成同一个动作，「另立一档」在键位层就退化了
  assert.notEqual(resolveReaderKey('d'), resolveReaderKey(' '))
  assert.notEqual(resolveReaderKey('d', true), resolveReaderKey(' ', true))
})

test('未绑定的键一律返回 none（不误触发）', () => {
  // 2026-10-10：N/P 从这份名单移出（已改派为导航键 navNext/navPrev）
  for (const key of ['q', 'z', 'Enter', 'F1', '阿', 'Shift', 'ArrowDown']) {
    assert.equal(resolveReaderKey(key), 'none', key + ' 不该被绑定')
  }
})
test('订阅管理键：f 与 F 都要认（标签写的是「F」）', () => {
  assert.equal(resolveReaderKey('f'), 'manageFeeds')
  assert.equal(resolveReaderKey('F', true), 'manageFeeds', '标签写 F，按 Shift+F 也必须能用')
})

test('1 / 2 切视图密度（GR 原键位：1 = expanded view、2 = list view）', () => {
  assert.equal(resolveReaderKey('1'), 'expandedView')
  assert.equal(resolveReaderKey('2'), 'listView')
})

/**
 * 任务 6（2026-10-10 用户拍板 A 方案）：u 归还 GR 原义 + 补 GR 的三个导航键。
 *
 * GR spec §3.8 的三行原文：
 *  - 第 209 行 shift-n / shift-p 「navigation down/up」= 在**导航里**移动选中（不是文章列表）
 *  - 第 212 行 shift-o「navigation open subscription」= 打开导航中选中项
 *  - 第 250 行 u「订阅列表显隐」
 * 本仓库此前把 u 自加为「向上半页」（vim Ctrl-u 去掉 ctrl），与 GR 原义冲突，故归还。
 */
test('u 归还 GR 原义：左栏显隐', () => {
  assert.equal(resolveReaderKey('u'), 'toggleNav')
})

test('向上半页改由 shift+d 承担', () => {
  assert.equal(resolveReaderKey('d', true), 'halfPageUp')
  assert.equal(resolveReaderKey('d'), 'halfPageDown')
})

test('导航键 shift+n/p/o', () => {
  assert.equal(resolveReaderKey('N'), 'navNext')
  assert.equal(resolveReaderKey('P'), 'navPrev')
  assert.equal(resolveReaderKey('O'), 'navOpen')
})

test('R16-05 帮助表文案与新的列表语义一致（spec §4.6）', () => {
  const rows = READER_KEY_HELP.flatMap((section) => section.entries)
  const rowOf = (action) => rows.find((entry) => entry.bindings.some((binding) => binding.action === action))
  const jk = rowOf('next')
  const np = rowOf('scanNext')
  const o = rowOf('expand')
  const shiftO = rowOf('navOpen')
  assert.ok(jk !== undefined && np !== undefined && o !== undefined && shiftO !== undefined,
    '前置：帮助表里四行都在')
  assert.ok(jk.summary.includes('移动并展开（标已读）'), 'j/k 的文案必须写出「移动并展开、标已读」')
  assert.ok(np.summary.includes('不展开、不标读'), 'n/p 的文案必须写出「不展开、不标读」')
  assert.ok(o.summary.includes('折叠不改读态'), 'o 的文案必须写出「折叠不改读态」')
  assert.ok(shiftO.summary.includes('文件夹 = 折叠/展开'), 'shift+o 对文件夹的语义要如实写出（与 GR 不同）')
})

test('小写 n/p/o 仍是原语义，不被导航键抢占', () => {
  assert.equal(resolveReaderKey('n'), 'scanNext')
  assert.equal(resolveReaderKey('o'), 'expand')
  // p 同理：小写必须是扫视（brief 只列了 n/o，这里补 p，否则「不被抢占」在 p 上无判据）
  assert.equal(resolveReaderKey('p'), 'scanPrev')
})

/**
 * 帮助浮窗（2026-10-10）：`?` = 快捷键帮助（GR spec §3.8 第 255 行）。
 *
 * 这一组守的不是「浮窗画得对不对」，而是**浮窗里的文案与实现不许各说各话**。
 * 搬到浮窗之前，键位提示是一行手写字符串，它与 resolveReaderKey 之间没有任何机制保证一致；
 * 本仓库为这类脱节付过两次学费（按钮写「（R）」而实现只认 shift+R；界面写「F」而实现只认大写）。
 * 现在文案从这张表渲染，表与实现由下面三条测试互锁。
 */
test('? 是快捷键帮助（GR §3.8 第 255 行）', () => {
  assert.equal(resolveReaderKey('?'), 'help')
  // 浏览器在 shift+/ 时给的就是字面 '?'；某些布局/CapsLock 下 shiftKey 可能为真，两种都该认
  assert.equal(resolveReaderKey('?', true), 'help')
})

test('帮助表逐条反查：每一行声明的动作都必须与实现解析出来的完全一致', () => {
  const rows = READER_KEY_HELP.flatMap((section) => section.entries.map((entry) => ({ section, entry })))
  assert.ok(rows.length >= 15, '帮助表不该只剩几行（实际 ' + rows.length + '）')
  for (const { section, entry } of rows) {
    assert.ok(entry.bindings.length > 0, section.title + ' / ' + entry.label + ' 没有任何绑定')
    for (const binding of entry.bindings) {
      assert.equal(
        resolveReaderKey(binding.key, binding.shift === true),
        binding.action,
        section.title + ' / ' + entry.label + '：键 ' + JSON.stringify(binding.key) + ' 的解析结果与帮助表声明不一致',
      )
    }
  }
})

test('帮助行必须写出它自己的每一条绑定（防止改了绑定忘了改文案）', () => {
  // 键在帮助行里的写法：字面值或小写形式；空格与 Escape 读不出字面值，用界面惯用的写法
  const shownAs = (key) => key === ' ' ? ['空格'] : key === 'Escape' ? ['Esc'] : [key, key.toLowerCase()]
  for (const section of READER_KEY_HELP) {
    for (const entry of section.entries) {
      for (const binding of entry.bindings) {
        assert.ok(
          shownAs(binding.key).some((shown) => entry.label.includes(shown)),
          '帮助行「' + entry.label + '」没写出它的绑定键 ' + JSON.stringify(binding.key),
        )
      }
    }
  }
})

test('帮助表反向覆盖：实现里能返回的动作，都必须出现在帮助表里', () => {
  // 动作全集从**编译产物**里取，而不是在测试里再抄一份清单 —— 抄一份的话，
  // 「实现加了新键、忘了写帮助」这条恰恰漏掉（两份清单都不含它，测试照样绿）。
  const source = readFileSync(new URL('../lib/keys.js', import.meta.url), 'utf8')
  const returned = new Set([...source.matchAll(/return\s+'([A-Za-z]+)'/g)].map((match) => match[1]))
  returned.delete('none')
  assert.ok(returned.size >= 20, '动作全集没解析出来（只拿到 ' + returned.size + ' 个），先修这条测试的取值方式')
  const covered = new Set(READER_KEY_HELP.flatMap((s) => s.entries.flatMap((e) => e.bindings.map((b) => b.action))))
  const missing = [...returned].filter((action) => !covered.has(action))
  assert.deepEqual(missing, [], '这些动作在实现里可达，却没写进帮助表：' + missing.join('、'))
})

/**
 * `i` = 展开 / 折叠正文图片（R6 04；spec 决策 10 / 12 / 13）。
 *
 * 这一组钉两件事：① 键位与帮助表互锁；② 产物里必须是**字面量** `return 'toggleImages'`。
 * ② 不能省成「测试绿了就算」：既有的反向覆盖测试用正则 `return\s+'([A-Za-z]+)'` 从
 * `lib/keys.js` 抓动作名，**三元里的返回值抓不到**（`实测`：它只抓到 21 个动作，漏掉
 * `pageDown` / `pageUp` / `halfPageDown` / `halfPageUp`）。若把 `case 'i'` 写成
 * `return view === 'article' ? 'toggleImages' : 'none'`，反向覆盖照样绿而判据完全失效 ——
 * 所以这里直接断言产物字节（spec 验收 16）。
 */
test("i 键解析为 toggleImages（正文图片开关；spec 验收 15）", () => {
  assert.equal(resolveReaderKey('i'), 'toggleImages')
  // 大写 I 不绑：`i` 是「整篇图片」，与 r/R、f/F 那种「界面写大写、实现两种都认」不同，
  // 帮助表里写的就是小写 i，实现也只认小写 —— 免得「按 shift+i 也生效」成为没写进帮助的暗行为。
  assert.equal(resolveReaderKey('I'), 'none')
})

test("帮助表里 i 那一行的 scope 是 article（仅正文），标签已补（spec 验收 15 / 决策 12）", () => {
  const rows = READER_KEY_HELP.flatMap((section) => section.entries)
  const row = rows.find((entry) => entry.bindings.some((binding) => binding.action === 'toggleImages'))
  assert.ok(row !== undefined, '帮助表里必须有 toggleImages 那一行（浮窗不许漏掉真实可用的键）')
  // scope 必须是新增的 article 档：标成 listArticle 就是让帮助浮窗在列表页撒谎 ——
  // 而 `i` 在列表页什么都不做（守卫在 routeKey 的 view 判断里）。
  assert.equal(row.scope, 'article', 'i 只在正文页生效，scope 必须是 article')
  assert.ok(row.label.includes('i'), '帮助行要写出它的绑定键')
  // READER_HELP_SCOPE_LABEL 是穷尽的 Record：扩枚举后 tsc 会强制补标签，这里钉住标签文案。
  assert.equal(READER_HELP_SCOPE_LABEL['article'], '仅正文')
})

test("产物字节：lib/keys.js 里存在字面量 return 'toggleImages'（不许写成三元）", () => {
  const source = readFileSync(new URL('../lib/keys.js', import.meta.url), 'utf8')
  assert.ok(
    source.includes("return 'toggleImages'"),
    "lib/keys.js 里没有字面量 return 'toggleImages' —— 写成三元时反向覆盖正则看不见它，" +
    '验收 16 会给出假绿（spec 决策 13 的实测记录）',
  )
})

/**
 * `t` = 两态循环（R7 03，spec §4.1 / §4.5 / 验收 14）。
 *
 * 两处必须同步：`resolveReaderKey` 认它、`READER_KEY_HELP` 写它。帮助表反向覆盖测试只能
 * 保证「动作出现了」，不能保证它的视图范围写对 —— 所以这里同时钉 `scope: 'article'`：
 * `t` 在列表页什么都改不了（正文都没有），标成 any 就是让帮助浮窗撒谎。
 */
test('t 是两态循环键，且只在正文页生效（R7 03 / 验收 14）', () => {
  assert.equal(resolveReaderKey('t'), 'cycleTranslation')
  // 大写 T 不绑：与 i 同一口径，帮助表写的是小写 t，实现只认小写。
  assert.equal(resolveReaderKey('T'), 'none')
  const row = READER_KEY_HELP
    .flatMap((section) => section.entries)
    .find((entry) => entry.bindings.some((binding) => binding.action === 'cycleTranslation'))
  assert.ok(row !== undefined, '帮助表里必须有 cycleTranslation 那一行')
  assert.equal(row.scope, 'article', 't 只在正文页生效')
  assert.match(row.summary, /原文 \/ 对照/, '帮助必须写实际的两态，不许再出现第三次“译文态”')
  assert.ok(row.label.includes('t'), '帮助行要写出它的绑定键')
  assert.equal(READER_HELP_SCOPE_LABEL['article'], '仅正文')
})
