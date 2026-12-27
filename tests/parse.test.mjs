/**
 * 三格式归一测试：钉死 RSS2.0 / RSS1.0(RDF) / Atom 的字段映射与日期归一。
 * 依赖构建产物 lib/（npm test 前先 dev_build_plugin 或 bash scripts/build.sh）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseFeed } from '../lib/feed/parse.js'
import { toIsoUtc } from '../lib/feed/date.js'
import { deriveItemId, resolveItemIds } from '../lib/feed/item-id.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const fixture = (name) => readFileSync(join(ROOT, 'tests', 'fixtures', name), 'utf8')

test('RSS 2.0：字段映射、CDATA、相对链接、实体解码', () => {
  const feed = parseFeed(fixture('rss2.xml'), 'https://example.com/feed.xml')

  assert.equal(feed.format, 'rss2')
  assert.equal(feed.title, '示例科技博客')
  assert.equal(feed.items.length, 2)

  const [first, second] = feed.items
  assert.equal(first.id, 'post-59')
  assert.equal(first.link, 'https://example.com/blog/ts-59')
  assert.equal(first.publishedAt, '2018-04-02T02:00:00.000Z', '单位数日期 + 带偏移时区必须归一成 UTC')
  assert.equal(first.publishedRaw, 'Mon, 2 Apr 2018 10:00:00 +0800')
  assert.equal(first.author, '张三')
  assert.match(first.summary, /CDATA 里的 <b>HTML<\/b>/)

  assert.equal(second.link, 'https://example.com/blog/rust-zig', '相对链接要按源地址补全')
  assert.equal(second.publishedAt, '2003-06-03T09:39:21.000Z')
  assert.equal(second.author, '王五', '缺少 dc:creator 时必须回落到 RSS 2.0 的 <author>')
  assert.equal(second.summary, '相对链接 + 实体：Tom & Jerry ’s', '内置实体与数字实体都要解码')
  assert.equal(second.id, undefined, '没给 guid 时不得凭空编造 id')
})

test('RSS 1.0 (RDF)：条目与 dc:date', () => {
  const feed = parseFeed(fixture('rss1.xml'), 'https://rss1.example.net/feed')

  assert.equal(feed.format, 'rss1')
  assert.equal(feed.title, 'RSS 1.0 示例')
  assert.equal(feed.items.length, 1)
  assert.equal(feed.items[0].link, 'https://rss1.example.net/a')
  assert.equal(feed.items[0].publishedAt, '2020-01-02T03:04:05.000Z')
  assert.equal(feed.items[0].author, '赵六', 'RSS 1.0 的作者在 dc:creator 里')
  assert.equal(feed.items[0].summary, 'RDF 描述')
})

test('Atom：link 属性取值、published 缺失时用 updated 兜底', () => {
  const feed = parseFeed(fixture('atom.xml'), 'https://atom.example.org/feed.xml')

  assert.equal(feed.format, 'atom')
  assert.equal(feed.title, 'Atom 示例')
  assert.equal(feed.items.length, 2)

  const [first, second] = feed.items
  assert.equal(first.id, 'tag:atom.example.org,2024:repro')
  assert.equal(first.link, 'https://atom.example.org/posts/repro')
  assert.equal(first.author, '李四')
  assert.equal(first.publishedAt, '2024-04-30T00:15:00.000Z', '带偏移的 ISO8601 也要落到 UTC')
  assert.equal(second.link, 'https://atom.example.org/posts/updated-only')
  assert.equal(second.publishedAt, '2024-05-02T00:00:00.000Z', '缺 published 必须回退到 updated')
  assert.equal(second.summary, '<p>content 兜底</p>', '缺 summary 必须回退到 content')
  assert.equal(second.author, undefined, 'Atom 第二条没有 author：不得编造作者')
})

test('RSS 2.0：dc:creator 优先于 <author>；无作者与纯空白 author 都是 undefined', () => {
  const xml = '<?xml version="1.0" encoding="UTF-8"?>'
    + '<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">'
    + '<channel><title>t</title>'
    + '<item><title>两者都有</title><link>https://ex.test/both</link>'
    + '<dc:creator>张三</dc:creator><author>李四</author></item>'
    + '<item><title>空白作者</title><link>https://ex.test/blank</link><author>   </author></item>'
    + '<item><title>没有作者</title><link>https://ex.test/none</link></item>'
    + '</channel></rss>'

  const feed = parseFeed(xml, 'https://ex.test/feed.xml')
  assert.equal(feed.items[0].author, '张三', '同时给出时 dc:creator 优先（既有优先级不变）')
  assert.equal(feed.items[1].author, undefined, '纯空白 <author> 不得变成空串作者')
  assert.equal(feed.items[2].author, undefined, '没有 author 时不得编造')
})

test('正文优先：content 比 description 长时必须取 content（否则等于扔掉全文）', () => {
  const longBody = '<p>' + '正文段落。'.repeat(120) + '</p>' // 480 字，远长于摘要
  const xml = '<?xml version="1.0" encoding="UTF-8"?>'
    + '<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">'
    + '<channel><title>t</title>'
    + '<item><title>带全文</title><link>https://ex.test/a</link><description>短摘要</description>'
    + '<content:encoded><![CDATA[' + longBody + ']]></content:encoded></item>'
    + '<item><title>只有摘要</title><link>https://ex.test/b</link><description>只有摘要</description></item>'
    + '</channel></rss>'

  const feed = parseFeed(xml, 'https://ex.test/feed.xml')
  assert.match(feed.items[0].summary, /正文段落/, '必须取更完整的 content:encoded')
  assert.equal(feed.items[1].summary, '只有摘要', '没有 content 时回落到 description')
})

test('正文优先：Atom 的 content 同样优先于 summary', () => {
  const longBody = '完整内容。'.repeat(80)
  const xml = '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>t</title>'
    + '<entry><title>a</title><id>tag:1</id><updated>2024-05-02T00:00:00Z</updated>'
    + '<summary>短摘要</summary><content type="html">' + longBody + '</content></entry>'
    + '</feed>'
  const feed = parseFeed(xml, 'https://ex.test/feed.xml')
  assert.equal(feed.items[0].summary, longBody, 'content 更长时必须取 content')
})

test('非 feed 输入判为 unknown，且不抛异常', () => {
  const feed = parseFeed(fixture('notafeed.html'), 'https://example.com/')
  assert.equal(feed.format, 'unknown')
  assert.equal(feed.items.length, 0)
})

test('日期归一：非法值返回 undefined 而不编造', () => {
  assert.equal(toIsoUtc(''), undefined)
  assert.equal(toIsoUtc(undefined), undefined)
  assert.equal(toIsoUtc('不是日期'), undefined)
  assert.equal(toIsoUtc('2024-05-01T12:00:00Z'), '2024-05-01T12:00:00.000Z')
  assert.equal(toIsoUtc('Mon, 2 Apr 2018 10:00:00 +0800'), '2018-04-02T02:00:00.000Z')
  assert.equal(toIsoUtc('Thu, 01 Jan 1970 00:00:00 GMT'), '1970-01-01T00:00:00.000Z')
  assert.equal(toIsoUtc('32 Jan 2024 10:00:00 GMT'), undefined, '1 月 32 日越界进位必须拒绝（走 RFC822 兜底分支）')
})

test('条目 id 稳定派生：同一输入恒等，不同 guid 不同 id', () => {
  const a = deriveItemId('feed-1', { id: 'guid-a', link: 'https://x/1', title: 't' })
  const b = deriveItemId('feed-1', { id: 'guid-a', link: 'https://x/1', title: 't' })
  assert.equal(a, b)

  assert.notEqual(a, deriveItemId('feed-1', { id: 'guid-b', link: 'https://x/1', title: 't' }))
  assert.notEqual(a, deriveItemId('feed-2', { id: 'guid-a', link: 'https://x/1', title: 't' }), '同一文章在两个源里必须各自独立')

  // 无 guid 时退到 link
  const byLink = deriveItemId('feed-1', { link: 'https://x/2' })
  assert.equal(byLink, deriveItemId('feed-1', { link: 'https://x/2', title: '变了也不影响' }))
})
test('身份解析：同一响应里 id 重复但 URL 不同 ⇒ 不信源给的 id，退到 URL（不变量 2）', () => {
  const items = [
    { id: 'dup', link: 'https://x/1', title: 'A' },
    { id: 'dup', link: 'https://x/2', title: 'B' },
  ]
  const { ids, untrusted } = resolveItemIds("feed-1", items)
  assert.equal(untrusted, 2, '两条都换了派生依据')
  assert.notEqual(ids[0], ids[1], '不能塌成同一条 —— 否则后写的会覆盖前一条，静默丢数据')
  assert.equal(ids[0], deriveItemId('feed-1', { link: 'https://x/1', title: 'A' }), '退一级的含义：结果应与本来就没有 id 时一致')
  assert.equal(ids[1], deriveItemId('feed-1', { link: 'https://x/2', title: 'B' }))
})

test('身份解析：id 重复且 URL 也相同 ⇒ 是源里重复列出的同一条，保持同一个 id 交给下游去重', () => {
  const items = [
    { id: 'dup', link: 'https://x/1', title: 'A' },
    { id: 'dup', link: 'https://x/1', title: 'A' },
  ]
  const { ids, untrusted } = resolveItemIds("feed-1", items)
  assert.equal(untrusted, 0, '这不是源不可信，是同一篇文章被列了两遍')
  assert.equal(ids[0], ids[1])
})

test('身份解析：没有重复时逐条结果与 deriveItemId 完全一致（不改变既有行为）', () => {
  const items = [{ id: 'a', link: 'https://x/1' }, { id: 'b', link: 'https://x/2' }, { link: 'https://x/3' }]
  const { ids, untrusted } = resolveItemIds("feed-1", items)
  assert.equal(untrusted, 0)
  assert.deepEqual(ids, items.map((item) => deriveItemId('feed-1', item)))
})

test('身份解析：三条里两条同 URL、一条不同 ⇒ 只重算撞车组，同 URL 的仍是同一条', () => {
  const items = [
    { id: 'dup', link: 'https://x/1' },
    { id: 'dup', link: 'https://x/1' },
    { id: 'dup', link: 'https://x/2' },
  ]
  const { ids, untrusted } = resolveItemIds("feed-1", items)
  assert.equal(untrusted, 3)
  assert.equal(ids[0], ids[1], 'URL 相同就还是同一条')
  assert.notEqual(ids[0], ids[2])
})


test('条目链接只放行 http/https：javascript: / data: / file: / mailto: 归一成空串，相对与合法链接不变', () => {
  // P0-1 判据：feed 的 <link> 由发布者控制。非 http(s) 一律 ''（本仓既有「无链接」语义），
  // 否则它会原样进客户端的 <a href>，成为同源脚本执行面。
  const rss = (link) => '<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>'
    + '<item><title>x</title><link>' + link + '</link><guid>g</guid></item></channel></rss>'
  for (const bad of ['javascript:alert(1)', 'data:text/html,alert(1)', 'file:///etc/passwd', 'mailto:x@example.com']) {
    assert.equal(parseFeed(rss(bad), 'https://example.com/feed.xml').items[0].link, '', bad + ' 不能进 items.link')
  }
  assert.equal(parseFeed(rss('/post/1'), 'https://example.com/feed.xml').items[0].link, 'https://example.com/post/1',
    '相对链接仍按源地址绝对化')
  assert.equal(parseFeed(rss('https://example.com/a'), 'https://example.com/feed.xml').items[0].link, 'https://example.com/a',
    '合法 https 链接逐字不变')

  // Atom 走的是另一条取值路径（link 是属性而不是元素文本），单独钉一条。
  const atom = (href) => '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>t</title>'
    + '<entry><title>x</title><id>g</id><link href="' + href + '"/></entry></feed>'
  assert.equal(parseFeed(atom('javascript:alert(1)'), 'https://atom.example/feed').items[0].link, '')
  assert.equal(parseFeed(atom('/posts/1'), 'https://atom.example/feed').items[0].link, 'https://atom.example/posts/1')
})
