/**
 * 导出渲染的第一层（票 02）：段落 / 标题 / 代码围栏 / 链接 / 粗体。
 *
 * 这个模块是纯函数，测试直接 import 产出的 `lib/article-markdown.js`，不经过 store 或宿主。
 * 票 05 会把列表 / 引用 / 图片 / 表格 / 斜体 / 行内代码补到这里；本文件的用例只钉本票承诺的
 * 那部分，避免提前锁死后续票的实现形状。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderArticleMarkdown } from '../lib/article-markdown.js'

test('段落：纯文本原样输出', () => {
  assert.equal(renderArticleMarkdown([{ kind: 'p', text: '第一段。' }]), '第一段。')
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
