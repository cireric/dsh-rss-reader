/**
 * 导出渲染：票 02 的段落 / 标题 / 代码围栏 / 链接 / 粗体，票 05 补列表 / 引用 / 图片 /
 * 表格 / 斜体 / 行内代码。
 *
 * 这个模块是纯函数，测试直接 import 产出的 `lib/article-markdown.js`，不经过 store 或宿主。
 * 每条用例只钉外部行为：输入块字面量 → 输出 Markdown 逐字相等。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderArticleMarkdown } from '../lib/article-markdown.js'

test('段落：纯文本原样输出', () => {
  assert.equal(renderArticleMarkdown([{ kind: 'p', text: '第一段。' }]), '第一段。')
})

test('段落：text 不是字符串时按空串处理，不写成 [object Object] 或数字文本', () => {
  assert.equal(renderArticleMarkdown([{ kind: 'p', text: { a: 1 } }]), '')
  assert.equal(renderArticleMarkdown([{ kind: 'p', text: 42 }]), '')
})

test('标题：按 level 输出 # 前缀', () => {
  assert.equal(renderArticleMarkdown([{ kind: 'h', level: 2, text: '小节' }]), '## 小节')
})

test('代码围栏：不带语言标签（块里没有语言字段，不许编造）', () => {
  assert.equal(
    renderArticleMarkdown([{ kind: 'pre', text: 'const a = 1\nconsole.log(a)' }]),
    '```\nconst a = 1\nconsole.log(a)\n```',
  )
})

test('代码围栏：正文含三反引号时围栏加长到最长连续反引号 + 1，避免提前闭栏', () => {
  assert.equal(
    renderArticleMarkdown([{ kind: 'pre', text: '```\ninner\n```' }]),
    '````\n```\ninner\n```\n````',
  )
})

test('段落：行首块级标记被转义，保持段落语义', () => {
  const cases = [
    ['# 不是标题', '\\# 不是标题'],
    ['### 三级也不是标题', '\\### 三级也不是标题'],
    ['> 不是引用', '\\> 不是引用'],
    ['- 不是列表', '\\- 不是列表'],
    ['+ 不是列表', '\\+ 不是列表'],
    ['* 不是列表', '\\* 不是列表'],
    ['1. 不是有序列表', '1\\. 不是有序列表'],
  ]
  for (const [text, expected] of cases) {
    assert.equal(renderArticleMarkdown([{ kind: 'p', text }]), expected, text)
  }
})

test('段落：行内 * / _ 按原文保留（已知边界，不做整篇 Markdown 转义）', () => {
  assert.equal(
    renderArticleMarkdown([{ kind: 'p', text: '字面 *星号* 与 _下划线_ 原样保留' }]),
    '字面 *星号* 与 _下划线_ 原样保留',
  )
})

test('段落内联：链接与粗体按 run 映射，text 原样拼接', () => {
  assert.equal(
    renderArticleMarkdown([{
      kind: 'p',
      runs: [
        { kind: 'text', text: '详见' },
        { kind: 'link', text: '官方文档', href: 'https://ex.test/doc' },
        { kind: 'text', text: '，' },
        { kind: 'strong', text: '务必' },
        { kind: 'text', text: '先读。' },
      ],
    }]),
    '详见[官方文档](https://ex.test/doc)，**务必**先读。',
  )
})

test('空块列表：返回空串', () => {
  assert.equal(renderArticleMarkdown([]), '')
})

test('多个块之间用空行分隔，末尾不追加多余空行', () => {
  assert.equal(
    renderArticleMarkdown([
      { kind: 'h', level: 1, text: '标题' },
      { kind: 'p', text: '正文' },
      { kind: 'pre', text: 'code' },
    ]),
    '# 标题\n\n正文\n\n```\ncode\n```',
  )
})

test('行内斜体：em run 映射成 *text*', () => {
  assert.equal(
    renderArticleMarkdown([{
      kind: 'p',
      runs: [
        { kind: 'text', text: '这里有' },
        { kind: 'em', text: '重点' },
        { kind: 'text', text: '。' },
      ],
    }]),
    '这里有*重点*。',
  )
})

test('行内代码：code run 映射成反引号包裹', () => {
  assert.equal(
    renderArticleMarkdown([{
      kind: 'p',
      runs: [
        { kind: 'text', text: '运行 ' },
        { kind: 'code', text: 'npm test' },
        { kind: 'text', text: ' 即可。' },
      ],
    }]),
    '运行 `npm test` 即可。',
  )
})

test('有序列表：每项单独一行，前缀从 1. 递增', () => {
  assert.equal(
    renderArticleMarkdown([{ kind: 'list', ordered: true, items: ['第一步', '第二步'] }]),
    '1. 第一步\n2. 第二步',
  )
})

test('无序列表：itemRuns 里的链接进入列表项', () => {
  assert.equal(
    renderArticleMarkdown([{
      kind: 'list',
      ordered: false,
      items: ['官方文档', '更新日志'],
      itemRuns: [
        [{ kind: 'link', text: '官方文档', href: 'https://ex.test/doc' }],
        [{ kind: 'text', text: '更新日志' }],
      ],
    }]),
    '- [官方文档](https://ex.test/doc)\n- 更新日志',
  )
})

test('列表：itemRuns 长度与 items 不一致时整份回落 items 纯文本', () => {
  assert.equal(
    renderArticleMarkdown([{
      kind: 'list',
      ordered: false,
      items: ['甲', '乙'],
      itemRuns: [[{ kind: 'link', text: '甲', href: 'https://ex.test/a' }]],
    }]),
    '- 甲\n- 乙',
  )
})

test('列表：非字符串条目留空项，不编造 [object Object] / 数字文本', () => {
  assert.equal(
    renderArticleMarkdown([{ kind: 'list', ordered: false, items: [1, { b: 2 }] }]),
    '- \n- ',
  )
})

test('引用：多行每行加 > 前缀，空行输出 >', () => {
  assert.equal(
    renderArticleMarkdown([{ kind: 'quote', text: '第一行\n\n第三行' }]),
    '> 第一行\n>\n> 第三行',
  )
})

test('图片：有 alt 原样输出，缺 alt 留空方括号，缺 src 或非字符串跳过该块', () => {
  assert.equal(
    renderArticleMarkdown([{ kind: 'img', src: 'https://ex.test/a.png', alt: '示意图', caption: '图 1' }]),
    '![示意图](https://ex.test/a.png)',
  )
  assert.equal(
    renderArticleMarkdown([{ kind: 'img', src: 'https://ex.test/a.png' }]),
    '![](https://ex.test/a.png)',
  )
  assert.equal(
    renderArticleMarkdown([
      { kind: 'p', text: '前' },
      { kind: 'img', alt: '没有地址' },
      { kind: 'img', src: 42, alt: '地址不是字符串' },
      { kind: 'p', text: '后' },
    ]),
    '前\n\n后',
  )
})

test('表格：三列按 align 整列对齐，单元格里的 | 被转义', () => {
  assert.equal(
    renderArticleMarkdown([{
      kind: 'table',
      header: ['名称', '数量', '价格'],
      rows: [
        ['A|B', '1', '2'],
        ['C', '3', '4'],
      ],
      align: ['left', 'center', 'right'],
    }]),
    '| 名称 | 数量 | 价格 |\n| :--- | :---: | ---: |\n| A\\|B | 1 | 2 |\n| C | 3 | 4 |',
  )
})

test('表格：header 缺席时补等长空表头行，行数据原样保留', () => {
  assert.equal(
    renderArticleMarkdown([{
      kind: 'table',
      rows: [['甲', '乙'], ['丙', '丁']],
      align: [undefined, 'center'],
    }]),
    '|  |  |\n| --- | :---: |\n| 甲 | 乙 |\n| 丙 | 丁 |',
  )
})

test('表格：非字符串单元格留空，列数不变', () => {
  assert.equal(
    renderArticleMarkdown([{
      kind: 'table',
      header: ['名称', 1],
      rows: [[2, '乙']],
    }]),
    '| 名称 |  |\n| --- | --- |\n|  | 乙 |',
  )
})

test('结构复杂的一篇：块与 run 组合后逐字符合预期', () => {
  assert.equal(
    renderArticleMarkdown([
      { kind: 'h', level: 2, text: '环境准备' },
      {
        kind: 'p',
        runs: [
          { kind: 'text', text: '安装 ' },
          { kind: 'strong', text: 'Node 22' },
          { kind: 'text', text: ' 后运行 ' },
          { kind: 'code', text: 'npm ci' },
          { kind: 'text', text: '，详见 ' },
          { kind: 'link', text: '文档', href: 'https://ex.test/doc' },
          { kind: 'text', text: ' 与 ' },
          { kind: 'em', text: '注意事项' },
          { kind: 'text', text: '。' },
        ],
      },
      {
        kind: 'list',
        ordered: true,
        items: ['安装依赖', '启动服务'],
        itemRuns: [
          [{ kind: 'text', text: '安装依赖' }],
          [{ kind: 'link', text: '启动服务', href: 'https://ex.test/start' }],
        ],
      },
      { kind: 'list', ordered: false, items: ['甲', '乙'] },
      { kind: 'quote', text: '第一行\n第二行' },
      { kind: 'img', src: 'https://ex.test/pic.png', alt: '架构图', caption: '图 1' },
      { kind: 'table', header: ['项', '值'], rows: [['超时', '30s']], align: ['left', undefined] },
      { kind: 'pre', text: 'npm test' },
    ]),
    [
      '## 环境准备',
      '',
      '安装 **Node 22** 后运行 `npm ci`，详见 [文档](https://ex.test/doc) 与 *注意事项*。',
      '',
      '1. 安装依赖',
      '2. [启动服务](https://ex.test/start)',
      '',
      '- 甲',
      '- 乙',
      '',
      '> 第一行',
      '> 第二行',
      '',
      '![架构图](https://ex.test/pic.png)',
      '',
      '| 项 | 值 |',
      '| :--- | --- |',
      '| 超时 | 30s |',
      '',
      '```',
      'npm test',
      '```',
    ].join('\n'),
  )
})

test('未知 run：保留文字，不丢内容也不加标记', () => {
  assert.equal(
    renderArticleMarkdown([{
      kind: 'p',
      runs: [
        { kind: 'text', text: '前' },
        { kind: 'mark', text: '中' },
        { kind: 'text', text: '后' },
      ],
    }]),
    '前中后',
  )
})

test('畸形 runs 整份回落 block.text；空 href 链接退回纯文本不拼空链接', () => {
  assert.equal(
    renderArticleMarkdown([{ kind: 'p', text: '回落文字', runs: [] }]),
    '回落文字',
  )
  assert.equal(
    renderArticleMarkdown([{ kind: 'p', text: '回落文字', runs: [null, { kind: 'text', text: '半截' }] }]),
    '回落文字',
  )
  assert.equal(
    renderArticleMarkdown([{ kind: 'p', text: '回落文字', runs: [{ kind: 'text', text: 42 }] }]),
    '回落文字',
  )
  assert.equal(
    renderArticleMarkdown([{
      kind: 'p',
      runs: [
        { kind: 'link', text: '缺地址' },
        { kind: 'text', text: '与' },
        { kind: 'link', text: '空地址', href: '' },
      ],
    }]),
    '缺地址与空地址',
  )
})

test('agent 模式：仅保留链接地址、不还原样式、图片输出 [图片] 占位且共享其余块逻辑', () => {
  assert.equal(
    renderArticleMarkdown([
      {
        kind: 'p',
        runs: [
          { kind: 'text', text: '详见' },
          { kind: 'link', text: '文档', href: 'https://ex.test/doc' },
          { kind: 'strong', text: '粗体' },
          { kind: 'em', text: '斜体' },
          { kind: 'code', text: 'cmd' },
        ],
      },
      { kind: 'p', text: '# 不转义的段落' },
      { kind: 'img', alt: '示意图' },
      { kind: 'img', src: 'https://ex.test/pic.png' },
      { kind: 'quote', text: '引用第一行\n引用第二行' },
      { kind: 'pre', text: '```\ninner\n```' },
    ], 'agent'),
    [
      '详见[文档](https://ex.test/doc)粗体斜体cmd',
      '# 不转义的段落',
      '[图片] 示意图',
      '[图片] https://ex.test/pic.png',
      '> 引用第一行\n> 引用第二行',
      '````\n```\ninner\n```\n````',
    ].join('\n\n'),
  )
})

test('表格：超多行表格不触发 Math.max 展开栈溢出', () => {
  const rows = Array.from({ length: 150_000 }, () => ['a'])
  const markdown = renderArticleMarkdown([{ kind: 'table', header: ['列'], rows }])
  const lines = markdown.split('\n')
  assert.equal(lines.length, 150_002, '应为表头 1 行 + 分隔行 1 行 + 数据 150000 行')
  assert.equal(lines[0], '| 列 |')
  assert.equal(lines[1], '| --- |')
  assert.equal(lines[150_001], '| a |')
})
