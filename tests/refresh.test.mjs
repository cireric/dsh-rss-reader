/**
 * 刷新编排测试：用内存 store + 本地 HTTP 源，把三条不变式钉死。
 * 关键是第 6、7 条——它们是「去重不是归档」的那两个坑（见 docs/pitfalls.md §5.2）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { refreshFeeds, selectStalestFeeds } from '../lib/refresh.js'
import { createLifecycle } from '../lib/lifecycle.js'
import { openDatabase, migrateSchema } from '../lib/storage/db.js'
import { writeConfigFile } from '../lib/storage/config-file.js'
import { createSqliteStore } from '../lib/store-sqlite.js'
import { memoryStore, strictMemoryStore, armConcurrentRead } from './helpers/reader-store-memory.mjs'
import { Config, apply } from '../lib/index.js'

// 内存桩已抽到 tests/helpers/reader-store-memory.mjs（C4-a）：refresh 用的是它的全量版，
// 连同「桩也必须守契约」的注释一起搬 —— 这里只留 import。
const LIMITS = { timeoutMs: 2000, maxBytes: 1_000_000, trustedTarget: true }
const BASE_OPTIONS = { limits: LIMITS, maxItemsPerFeed: 100, maxSeenPerFeed: 1000, maxContentChars: 100000, maxArticleCacheChars: 1000000, refreshConcurrency: 4 }

async function withServer(handler, run) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    return await run('http://127.0.0.1:' + port)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

/** 记录条目写入次数：用来钉「一次抓取最多一次 updateItem」与「304 不写」。 */
function watchItemWrites(store) {
  const writes = { saves: 0, updates: 0 }
  const saveItem = store.saveItem
  const updateItem = store.updateItem
  store.saveItem = async (...args) => {
    writes.saves += 1
    return saveItem.apply(store, args)
  }
  store.updateItem = async (...args) => {
    writes.updates += 1
    return updateItem.apply(store, args)
  }
  return writes
}

function rss(items) {
  const body = items.map((item) =>
    '<item><title>' + item.title + '</title><link>' + item.link + '</link><guid>' +
    item.guid + '</guid><pubDate>' + item.date + '</pubDate>' +
    (item.author === undefined ? '' : '<author>' + item.author + '</author>') +
    (item.description === undefined ? '' : '<description><![CDATA[' + item.description + ']]></description>') +
    '</item>').join('')
  return '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>' +
    '<title>测试源</title>' + body + '</channel></rss>'
}

const THREE_ITEMS = [
  { title: '第一篇', link: 'https://ex.test/1', guid: 'g1', date: 'Mon, 01 Jan 2024 00:00:00 GMT' },
  { title: '第二篇', link: 'https://ex.test/2', guid: 'g2', date: 'Tue, 02 Jan 2024 00:00:00 GMT' },
  { title: '第三篇', link: 'https://ex.test/3', guid: 'g3', date: 'Wed, 03 Jan 2024 00:00:00 GMT' },
]

function serveFeed(items) {
  return (req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' })
    res.end(rss(items))
  }
}

test('首次抓取：条目入库、游标记 id、源状态记标题', async () => {
  const store = memoryStore()
  await withServer(serveFeed(THREE_ITEMS), async (base) => {
    const outcomes = await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    assert.equal(outcomes.length, 1)
    assert.equal(outcomes[0].status, 'added')
    assert.equal(outcomes[0].added, 3)

    assert.equal(store.items.size, 3)
    const cursor = store.cursor(base + '/feed.xml')
    assert.equal(cursor.seen.length, 3)
    assert.equal(store.feed(base + '/feed.xml').title, '测试源')

    // 两侧都排序再比：中文串的字典序按 UTF-16 码点，手写顺序不可靠
    const titles = store.cursor(base + '/feed.xml').seen.map((id) => store.items.get(id).title).sort()
    assert.deepEqual(titles, ['第三篇', '第二篇', '第一篇'].sort(), '三个条目 id 都要进去重窗口')

    const sample = store.items.get(store.cursor(base + '/feed.xml').seen[0])
    assert.equal(sample.readAt, undefined, '新条目必须是未读')
    assert.equal(sample.starred, false)
  })
})

test('作者：新条目入库时带上源给的 author（RSS 2.0 <author>）', async () => {
  const store = memoryStore()
  const items = [
    { ...THREE_ITEMS[0], author: '张三' },
    THREE_ITEMS[1],
    THREE_ITEMS[2],
  ]
  await withServer(serveFeed(items), async (base) => {
    await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)

    const records = [...store.items.values()]
    const authored = records.filter((record) => record.author !== undefined)
    assert.equal(authored.length, 1, '只有源给了 author 的那条该带作者，不得给其余条目编造')
    assert.equal(authored[0].link, 'https://ex.test/1')
    assert.equal(authored[0].author, '张三')
  })
})

test('作者端到端：RSS 2.0 dc:creator 与 Atom author.name 都经真实刷新落库', async () => {
  const store = memoryStore()
  const rssXml = '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">'
    + '<channel><title>RSS 源</title>'
    + '<item><title>RSS 一篇</title><link>https://ex.test/e2e-rss</link><guid>e2e-rss</guid>'
    + '<dc:creator>张三</dc:creator></item></channel></rss>'
  const atomXml = '<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom">'
    + '<title>Atom 源</title><entry><title>Atom 一篇</title><link href="https://ex.test/e2e-atom"/>'
    + '<id>tag:ex.test,2024:e2e</id><author><name>李四</name></author></entry></feed>'

  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/xml' })
    res.end(req.url === '/atom.xml' ? atomXml : rssXml)
  }, async (base) => {
    const outcomes = await refreshFeeds([base + '/rss.xml', base + '/atom.xml'], store, BASE_OPTIONS)
    assert.deepEqual(outcomes.map((outcome) => outcome.status), ['added', 'added'])

    const byLink = new Map([...store.items.values()].map((record) => [record.link, record]))
    assert.equal(byLink.get('https://ex.test/e2e-rss').author, '张三', 'RSS 2.0 的 dc:creator 必须落库')
    assert.equal(byLink.get('https://ex.test/e2e-atom').author, '李四', 'Atom 的 author.name 必须落库')
  })
})

test('作者端到端（SQLite 真库）：解析 → refreshFeeds → items.author 落库与夹具一致', async () => {
  // memory store 的端到端只证明「编排把 author 传下去了」；它没有 schema、没有 SQL 列绑定，
  // 写侧漏列（UPSERT_ITEM / writeItem）在它那里永远绿。这条用真库把验收 1 的「落库端到端」补齐。
  const dir = mkdtempSync(join(tmpdir(), 'rss-refresh-author-db-'))
  const rssXml = '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">'
    + '<channel><title>RSS 源</title>'
    + '<item><title>RSS 一篇</title><link>https://ex.test/e2e-rss</link><guid>e2e-rss</guid>'
    + '<dc:creator>张三</dc:creator></item></channel></rss>'
  const atomXml = '<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom">'
    + '<title>Atom 源</title><entry><title>Atom 一篇</title><link href="https://ex.test/e2e-atom"/>'
    + '<id>tag:ex.test,2024:e2e</id><author><name>李四</name></author></entry></feed>'
  try {
    await withServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(req.url === '/atom.xml' ? atomXml : rssXml)
    }, async (base) => {
      const rssUrl = base + '/rss.xml'
      const atomUrl = base + '/atom.xml'
      const configPath = join(dir, 'config.json')
      // 真库的 updateFeed 要求源先在配置里（创建只走 upsert）：先写订阅真相，再开库。
      writeConfigFile(configPath, {
        version: 1,
        feeds: {
          [rssUrl]: { url: rssUrl, title: 'RSS 源' },
          [atomUrl]: { url: atomUrl, title: 'Atom 源' },
        },
      })
      const db = openDatabase(join(dir, 'rss.db'))
      try {
        migrateSchema(db)
        const store = createSqliteStore(db, configPath)
        const outcomes = await refreshFeeds([rssUrl, atomUrl], store, BASE_OPTIONS)
        assert.deepEqual(outcomes.map((outcome) => outcome.status), ['added', 'added'])

        const rssItemId = store.listItems(outcomes[0].feedId)[0][0]
        const atomItemId = store.listItems(outcomes[1].feedId)[0][0]
        const rssItem = store.item(rssItemId)
        const atomItem = store.item(atomItemId)
        assert.ok(rssItem !== undefined && atomItem !== undefined, '两条条目都必须能从 SQLite 读回')
        assert.equal(rssItem.author, '张三', 'RSS 2.0 的 dc:creator 必须落进 items.author')
        assert.equal(atomItem.author, '李四', 'Atom 的 author.name 必须落进 items.author')
        // 再绕过 store 读一次原始列：store 读侧的 normalizeAuthor 不能把「没写进去」掩盖成有值。
        assert.equal(db.prepare('SELECT author FROM items WHERE id = ?').get(rssItemId).author, '张三')
        assert.equal(db.prepare('SELECT author FROM items WHERE id = ?').get(atomItemId).author, '李四')
      } finally {
        db.close()
      }
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('作者补全：已有条目无作者、下一轮抓到作者 ⇒ 补上；第三轮换作者不覆盖', async () => {
  const store = memoryStore()
  const item = { title: '带作者的一篇', link: 'https://ex.test/author', guid: 'g-author', date: 'Mon, 01 Jan 2024 00:00:00 GMT' }
  let author
  await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' })
    res.end(rss([{ ...item, author }]))
  }, async (base) => {
    const first = await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    assert.equal(first[0].added, 1)
    const itemId = [...store.items.keys()][0]
    assert.equal(store.items.get(itemId).author, undefined, '前置条件：第一轮源没给作者')

    // 第二轮源补上了作者 ⇒ 本次响应里仍在的条目要从无到有补上
    author = '张三'
    const second = await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    assert.equal(second[0].added, 0, '补全不是新增')
    assert.equal(store.items.get(itemId).author, '张三', '老条目要从无到有补上作者')

    // 第三轮源改了作者名 ⇒ 已落库的作者是历史，不许被静默改写
    author = '李四'
    await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    assert.equal(store.items.get(itemId).author, '张三', '已有作者时不得被新抓取覆盖')
  })
})

test('作者补全：304 轮一条都不写（补全范围只限本次响应里仍在的条目）', async () => {
  const store = memoryStore()
  const item = { title: '一篇', link: 'https://ex.test/author-304', guid: 'g-author-304', date: 'Mon, 01 Jan 2024 00:00:00 GMT', author: '张三' }
  await withServer((req, res) => {
    if (req.headers['if-none-match'] === '"v1"') {
      res.writeHead(304)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/rss+xml', etag: '"v1"' })
    res.end(rss([item]))
  }, async (base) => {
    await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    const itemId = [...store.items.keys()][0]

    const writes = watchItemWrites(store)
    const again = await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    assert.equal(again[0].status, 'not-modified')
    assert.equal(writes.updates, 0, '304 没有响应条目，不得产生任何条目写入')
    assert.equal(writes.saves, 0, '304 没有响应条目，不得产生任何条目写入')
    assert.equal(store.items.get(itemId).author, '张三')
  })
})

test('作者补全与正文回填合并成一次 updateItem，两个条件都不成立时不空写', async () => {
  const store = memoryStore()
  const item = { title: '一篇', link: 'https://ex.test/author-summary', guid: 'g-author-summary', date: 'Mon, 01 Jan 2024 00:00:00 GMT' }
  let description = '短摘要'
  let author
  await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' })
    res.end(rss([{ ...item, description, author }]))
  }, async (base) => {
    await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    const itemId = [...store.items.keys()][0]
    const writes = watchItemWrites(store)

    // 同一轮里两个补全都成立：正文变长 + 作者从无到有
    description = '完整正文。'.repeat(300)
    author = '张三'
    await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)

    assert.equal(writes.updates, 1, 'summary 与 author 必须在同一次 updateItem 里合并（两次写会放大丢失更新面）')
    const after = store.items.get(itemId)
    assert.equal(after.summary, description)
    assert.equal(after.author, '张三')

    // 第三轮两个条件都不成立 ⇒ 一次也不许写
    const before = writes.updates
    await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    assert.equal(writes.updates, before, '没有要补的东西时不得空写')
  })
})

test('重复抓取同一份 feed：不重复入库、不重复变未读', async () => {
  const store = memoryStore()
  await withServer(serveFeed(THREE_ITEMS), async (base) => {
    await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    const second = await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    assert.equal(second[0].added, 0, '同一条目第二次抓取必须一条都不新增')
    assert.equal(store.items.size, 3)
  })
})

test('304 走 not-modified：不发全量重抓，只更新抓取时间', async () => {
  const store = memoryStore()
  let hits = 0
  await withServer((req, res) => {
    hits += 1
    if (req.headers['if-none-match'] === '"v1"') {
      res.writeHead(304)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/rss+xml', etag: '"v1"' })
    res.end(rss(THREE_ITEMS))
  }, async (base) => {
    await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    const again = await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    assert.equal(again[0].status, 'not-modified')
    assert.equal(again[0].added, 0)
    assert.equal(hits, 2)
    assert.ok(store.feed(base + '/feed.xml').lastFetchedAt, '304 也要记下抓取时间')
  })
})

test('单源失败就地降级，不阻断其余源', async () => {
  const store = memoryStore()
  await withServer((req, res) => {
    if (req.url === '/bad.xml') {
      res.writeHead(500)
      res.end('boom')
      return
    }
    res.writeHead(200, { 'content-type': 'application/rss+xml' })
    res.end(rss(THREE_ITEMS))
  }, async (base) => {
    const outcomes = await refreshFeeds([base + '/bad.xml', base + '/good.xml'], store, BASE_OPTIONS)
    const byStatus = Object.fromEntries(outcomes.map((o) => [o.url, o.status]))
    assert.equal(byStatus[base + '/bad.xml'], 'failed')
    assert.equal(byStatus[base + '/good.xml'], 'added', '坏源不能拖累好源')
    assert.match(store.feed(base + '/bad.xml').lastFailure, /500/)
    assert.equal(store.items.size, 3)
  })
})

/**
 * 失败标记必须只反映**最近一次**结果（契约见 src/domain.ts:28「最近一次失败原因；成功后清掉」）。
 *
 * 用户实测的病象：横幅一直写「月光博客（HTTP 502）」，而日志里该源连续十几次都是 not-modified ——
 * 即 502 只出现过一次、之后一路成功，标记却再没人清。根因是 304 分支用 `{...previous}` 写回，
 * 把旧的 lastFailure 一起带了回来。两条用例把「304 也是成功」这条钉住（200 那条防回归）。
 */
test('失败标记只反映最近一次：先 500 失败、再 304 成功 ⇒ 标记必须清掉', async () => {
  const store = memoryStore()
  let first = true
  await withServer((req, res) => {
    if (first) {
      first = false
      res.writeHead(500)
      res.end('boom')
      return
    }
    res.writeHead(304)
    res.end()
  }, async (base) => {
    const url = base + '/feed.xml'
    const [failed] = await refreshFeeds([url], store, BASE_OPTIONS)
    assert.equal(failed.status, 'failed', '前置条件：第一次失败')
    assert.match(store.feed(url).lastFailure, /500/, '前置条件：失败原因已记录')

    const [recovered] = await refreshFeeds([url], store, BASE_OPTIONS)
    assert.equal(recovered.status, 'not-modified', '前置条件：第二次是 304（源说内容没变）')
    assert.equal(store.feed(url).lastFailure, undefined,
      '304 也是成功：失败标记必须清掉 —— 否则「502 一闪而过、之后一路 304」的源会永远挂着失败横幅（用户实测）')
    assert.ok(store.feed(url).lastFetchedAt, '304 仍要记抓取时间')
  })
})

test('失败标记只反映最近一次：先 500 失败、再 200 成功 ⇒ 标记必须清掉', async () => {
  const store = memoryStore()
  let first = true
  await withServer((req, res) => {
    if (first) {
      first = false
      res.writeHead(500)
      res.end('boom')
      return
    }
    res.writeHead(200, { 'content-type': 'application/rss+xml' })
    res.end(rss(THREE_ITEMS))
  }, async (base) => {
    const url = base + '/feed.xml'
    const [failed] = await refreshFeeds([url], store, BASE_OPTIONS)
    assert.equal(failed.status, 'failed', '前置条件：第一次失败')

    const [recovered] = await refreshFeeds([url], store, BASE_OPTIONS)
    assert.equal(recovered.status, 'added', '前置条件：第二次成功拿到内容')
    assert.equal(store.feed(url).lastFailure, undefined, '成功之后不该再显示上一次的失败原因')
  })
})

test('保留量裁剪：只留最新的 N 条', async () => {
  const store = memoryStore()
  await withServer(serveFeed(THREE_ITEMS), async (base) => {
    await refreshFeeds([base + '/feed.xml'], store, { ...BASE_OPTIONS, maxItemsPerFeed: 2 })
    assert.equal(store.items.size, 2)
    const titles = [...store.items.values()].map((record) => record.title).sort()
    assert.deepEqual(titles, ['第三篇', '第二篇'], '被裁掉的必须是最旧的一条')
  })
})

test('已读态在重复抓取后必须保持（有 readAt 就不得回退成未读）', async () => {
  const store = memoryStore()
  await withServer(serveFeed(THREE_ITEMS), async (base) => {
    await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    const itemId = [...store.items.keys()][0]
    const record = store.items.get(itemId)
    await store.saveItem(itemId, { ...record, readAt: '2024-06-01T00:00:00.000Z' })

    await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)

    const after = store.items.get(itemId)
    assert.ok(after, '已读条目不得因重新抓取而消失')
    assert.equal(after.readAt, '2024-06-01T00:00:00.000Z', '已读态必须原样保留')
  })
})

test('去重窗口与保留量解耦：条目被裁掉后不得重新抓成新条目', async () => {
  const store = memoryStore()
  await withServer(serveFeed(THREE_ITEMS), async (base) => {
    const options = { limits: LIMITS, maxItemsPerFeed: 1, maxSeenPerFeed: 100, maxContentChars: 100000, maxArticleCacheChars: 1000000, refreshConcurrency: 1 }
    await refreshFeeds([base + '/feed.xml'], store, options)
    assert.equal(store.items.size, 1)

    const again = await refreshFeeds([base + '/feed.xml'], store, options)
    assert.equal(again[0].added, 0, '滚出保留量≠滚出去重窗口：不得重新变成未读')
    assert.equal(store.items.size, 1)
  })
})

test('正文回填：正文变长的已见过条目要更新，且已读态与新增计数都不受影响', async () => {
  const store = memoryStore()
  const item = { title: '一篇', link: 'https://ex.test/long', guid: 'g-long', date: 'Mon, 01 Jan 2024 00:00:00 GMT' }
  let description = '短摘要'
  await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' })
    res.end(rss([{ ...item, description }]))
  }, async (base) => {
    const first = await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    assert.equal(first[0].added, 1)
    const itemId = [...store.items.keys()][0]
    assert.equal(store.items.get(itemId).summary, '短摘要')

    // 用户把它标成已读
    await store.saveItem(itemId, { ...store.items.get(itemId), readAt: '2024-06-01T00:00:00.000Z' })

    // 源换了更完整的正文（同一 guid ⇒ 同一个条目 id）
    description = '完整正文。'.repeat(300)
    const second = await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)

    assert.equal(second[0].added, 0, '回填不该被算成新增条目')
    assert.equal(store.items.size, 1, '不该多出一个条目（id 派生必须稳定）')
    const after = store.items.get(itemId)
    assert.equal(after.summary, description, '正文必须被回填')
    assert.equal(after.readAt, '2024-06-01T00:00:00.000Z', '回填绝不能动已读态')
  })
})

test('正文上限：超长正文被截断并留下标记', async () => {
  const store = memoryStore()
  const long = 'X'.repeat(200)
  await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' })
    res.end(rss([{ title: 'a', link: 'https://ex.test/a', guid: 'g1', date: 'Mon, 01 Jan 2024 00:00:00 GMT', description: long }]))
  }, async (base) => {
    await refreshFeeds([base + '/feed.xml'], store, { ...BASE_OPTIONS, maxContentChars: 50 })
    const record = [...store.items.values()][0]
    assert.match(record.summary, /已截断/, '超长正文必须被截断并标注')
    assert.ok(record.summary.length < long.length, '截断后必须更短')
  })
})

test('正文升级：内容版本落后时，该源第一轮必须绕开条件请求（否则永远回填不了）', async () => {
  const store = memoryStore()
  const conditionalHeaders = []
  const item = { title: '一篇', link: 'https://ex.test/u', guid: 'g-u', date: 'Mon, 01 Jan 2024 00:00:00 GMT', description: '正文'.repeat(200) }
  await withServer((req, res) => {
    conditionalHeaders.push(req.headers['if-none-match'] ?? null)
    if (req.headers['if-none-match'] === '"v1"') { res.writeHead(304); res.end(); return }
    res.writeHead(200, { 'content-type': 'application/rss+xml', etag: '"v1"' })
    res.end(rss([item]))
  }, async (base) => {
    const feedId = base + '/feed.xml'
    await refreshFeeds([feedId], store, BASE_OPTIONS)
    assert.equal(store.feed(feedId).contentRevision, 2, '抓取成功后必须写内容版本')

    // 模拟旧数据：清掉版本号但保留 etag
    await store.saveFeed(feedId, { ...store.feed(feedId), contentRevision: undefined })
    await refreshFeeds([feedId], store, BASE_OPTIONS)

    assert.deepEqual(conditionalHeaders, [null, null], '升级轮不得带 If-None-Match（否则只拿到 304）')
    assert.equal(store.feed(feedId).contentRevision, 2, '升级轮结束后要写回版本号，避免每轮都全量')

    // 第三轮恢复正常的条件请求
    await refreshFeeds([feedId], store, BASE_OPTIONS)
    assert.deepEqual(conditionalHeaders, [null, null, '"v1"'], '升级完成后必须回到增量抓取')
  })
})

test('非法 URL 记为该源失败，不抛异常', async () => {
  const store = memoryStore()
  const outcomes = await refreshFeeds(['不是 URL'], store, BASE_OPTIONS)
  assert.equal(outcomes[0].status, 'failed')
  assert.match(outcomes[0].reason, /不是合法 URL/)
})
test('裁剪保护星标：满上限时删未读，星标一条都不动', async () => {
  const store = memoryStore()
  const mk = (n) => ({ title: 't' + n, link: 'https://ex.test/' + n, guid: 'g' + n, date: 'Mon, 0' + n + ' Jan 2024 00:00:00 GMT' })
  // 同一台服务器、可变响应体：换服务器会换 feedId，裁剪也就换了对象（这个坑我踩过一次）
  let payload = rss([mk(1), mk(2), mk(3), mk(4)])
  await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' })
    res.end(payload)
  }, async (base) => {
    const feedUrl = base + '/feed.xml'
    await refreshFeeds([feedUrl], store, { ...BASE_OPTIONS, maxItemsPerFeed: 4 })
    assert.equal(store.items.size, 4, '前置条件：先存满 4 条')

    // 把最旧的一条标为星标——它就是下轮最可能被裁的对象
    const oldest = [...store.items.entries()].sort((a, b) => (a[1].publishedAt ?? '').localeCompare(b[1].publishedAt ?? ''))[0][0]
    await store.saveItem(oldest, { ...store.items.get(oldest), starred: true })

    payload = rss([mk(1), mk(2), mk(3), mk(4), mk(5), mk(6)])
    await refreshFeeds([feedUrl], store, { ...BASE_OPTIONS, maxItemsPerFeed: 4 })

    assert.ok(store.items.has(oldest), '星标条目被裁剪删掉了 —— 这正是要防的回归')
    assert.equal(store.items.size, 4, '其余仍应裁到上限')
  })
})

test('正文缓存闸门：超限时清最旧的缓存，但条目本身与已读态保留', async () => {
  const store = memoryStore()
  const mk = (n) => ({ title: 't' + n, link: 'https://ex.test/' + n, guid: 'g' + n, date: 'Mon, 0' + n + ' Jan 2024 00:00:00 GMT' })
  const payload = rss([mk(1), mk(2), mk(3)])
  await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' })
    res.end(payload)
  }, async (base) => {
    const feedUrl = base + '/feed.xml'
    await refreshFeeds([feedUrl], store, BASE_OPTIONS)
    const ids = [...store.items.keys()]
    assert.equal(ids.length, 3, '前置条件：三条')

    // 三条都挂正文缓存（各 1000 字符，共 3000），中间那条标已读、抓取时间居中
    for (const [index, id] of ids.entries()) {
      const record = store.items.get(id)
      await store.saveItem(id, {
        ...record,
        readAt: index === 1 ? '2024-06-01T00:00:00.000Z' : record.readAt,
        article: { fetchedAt: '2024-0' + (index + 1) + '-01T00:00:00.000Z', blocks: [{ kind: 'p', text: 'x'.repeat(1000) }] },
      })
    }

    // 上限 1500 ⇒ 从最旧开始清两条，剩一条（1000 ≤ 1500）
    await refreshFeeds([feedUrl], store, { ...BASE_OPTIONS, maxArticleCacheChars: 1500 })

    const cached = [...store.items.values()].filter((r) => r.article !== undefined)
    assert.equal(cached.length, 1, '超限后应只剩一条缓存，实际 ' + cached.length + ' 条')
    assert.equal(store.items.size, 3, '清缓存不得删条目')
    const readOne = [...store.items.values()].find((r) => r.readAt === '2024-06-01T00:00:00.000Z')
    assert.ok(readOne !== undefined, '清缓存不得动已读态')
  })
})

test('正文缓存淘汰同时清掉阅读进度（M5 02 的「缓存淘汰可清理进度」）', async () => {
  // 判据只在这一层能钉住：判据本身（selectArticleEvictions）不动，动的是**副作用链**——
  // 清正文之后有没有把按它记的进度一起清掉。少了这一句，恢复会指向一段已经不在的正文。
  const store = memoryStore()
  const mk = (n) => ({ title: 't' + n, link: 'https://ex.test/' + n, guid: 'g' + n, date: 'Mon, 0' + n + ' Jan 2024 00:00:00 GMT' })
  await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' })
    res.end(rss([mk(1), mk(2), mk(3)]))
  }, async (base) => {
    const feedUrl = base + '/feed.xml'
    await refreshFeeds([feedUrl], store, BASE_OPTIONS)
    const ids = [...store.items.keys()]
    for (const [index, id] of ids.entries()) {
      const record = store.items.get(id)
      await store.saveItem(id, {
        ...record,
        article: { fetchedAt: '2024-0' + (index + 1) + '-01T00:00:00.000Z', blocks: [{ kind: 'p', text: 'x'.repeat(1000) }] },
      })
      await store.saveReadingProgress(id, 'v1', 0.5)
    }

    // 上限 1500 ⇒ 清两条最旧的
    await refreshFeeds([feedUrl], store, { ...BASE_OPTIONS, maxArticleCacheChars: 1500 })

    const cached = [...store.items.values()].filter((record) => record.article !== undefined)
    assert.equal(cached.length, 1, '前置条件：只剩一条缓存')
    const survivorId = [...store.items.entries()].find(([, record]) => record.article !== undefined)[0]
    for (const id of ids) {
      if (id === survivorId) {
        assert.deepEqual(store.readingProgress(id, 'v1'), { ratio: 0.5 }, '没被淘汰的那条进度必须留着')
        continue
      }
      assert.equal(store.readingProgress(id, 'v1'), undefined, '缓存被清掉的条目，进度也必须一起清（' + id + '）')
    }
  })
})

test('正文缓存闸门：现行的 blocks 形态同样要被统计到（2026-10-07 修回归）', async () => {
  const store = memoryStore()
  const payload = rss(THREE_ITEMS)
  await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' })
    res.end(payload)
  }, async (base) => {
    const feedUrl = base + '/feed.xml'
    await refreshFeeds([feedUrl], store, BASE_OPTIONS)
    const ids = [...store.items.keys()]
    assert.equal(ids.length, 3, '前置条件：三条')

    // **现行形态**：只写 blocks（index.ts 的 article 端点就是这样写的，paragraphs 已不再写入）。
    // 修复前闸门按 paragraphs 计字符 ⇒ 这里每条都算成 0 字符 ⇒ 永不触发，测试必须能抓到。
    for (const [index, id] of ids.entries()) {
      await store.saveItem(id, {
        ...store.items.get(id),
        article: {
          fetchedAt: '2024-0' + (index + 1) + '-01T00:00:00.000Z',
          revision: 2,
          blocks: [{ kind: 'p', text: 'x'.repeat(1000) }],
        },
      })
    }

    await refreshFeeds([feedUrl], store, { ...BASE_OPTIONS, maxArticleCacheChars: 1500 })

    const cached = [...store.items.values()].filter((r) => r.article !== undefined)
    assert.equal(cached.length, 1, 'blocks 形态也必须被闸门统计到；实际还剩 ' + cached.length + ' 条缓存')
    assert.equal(store.items.size, 3, '清缓存不得删条目')
  })
})

test('并发受控：同时在飞的抓取数不超过上限，且结果顺序与输入一致', async () => {
  const store = memoryStore()
  let inFlight = 0
  let peak = 0
  const slowFetch = async () => {
    inFlight += 1
    peak = Math.max(peak, inFlight)
    await new Promise((resolve) => setTimeout(resolve, 5))
    inFlight -= 1
    return { kind: 'ok', body: rss(THREE_ITEMS) }
  }
  const urls = Array.from({ length: 12 }, (_, i) => 'https://f' + i + '.test/feed')
  const outcomes = await refreshFeeds(urls, store, { ...BASE_OPTIONS, refreshConcurrency: 4, fetchFeedImpl: slowFetch })

  assert.equal(outcomes.length, 12, '每个输入都必须有结果，一个都不能少')
  assert.ok(peak >= 2, '并发峰值只有 ' + peak + ' —— 说明仍然是串行，并发没生效')
  assert.ok(peak <= 4, '并发峰值 ' + peak + ' 超过上限 4')
  assert.deepEqual(outcomes.map((o) => o.url), urls, '结果顺序必须与输入一致（并发不能打乱对应关系）')
})
test('正文回填的反面：源变短时不得用更短的正文覆盖更完整的正文', async () => {
  // 2026-10-07 变异测试发现的唯一真缺口：把 refresh.ts 里那句「只在更完整时才覆盖」的判定
  // 整个去掉，套件当时全绿 —— 说明这个方向从来没被断言过。
  const store = memoryStore()
  const item = { title: '一篇', link: 'https://ex.test/shrink', guid: 'g-shrink', date: 'Mon, 01 Jan 2024 00:00:00 GMT' }
  let description = '完整正文。'.repeat(300)
  await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' })
    res.end(rss([{ ...item, description }]))
  }, async (base) => {
    const first = await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    assert.equal(first[0].added, 1)
    const itemId = [...store.items.keys()][0]
    const full = store.items.get(itemId).summary
    assert.equal(full, description, '前置条件：先存下完整正文')

    // 源改版/摘要化：同样的 guid，但正文变短了
    description = '短了。'
    const second = await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    assert.equal(second[0].added, 0, '已见过不该算新增')
    assert.equal(store.items.get(itemId).summary, full,
      '已存的完整正文不得被更短的版本覆盖：降级会静默丢掉用户本来能读到的内容')
  })
})

/* ================= 丢失更新：刷新期间的写不得覆盖并发写入（2026-10-10） ================= */

const RACE_READ_AT = '2024-06-01T00:00:00.000Z'

test('正文回填期间并发标已读：不得用旧快照整体写回（丢失更新）', async () => {
  const store = memoryStore()
  const item = { title: '一篇', link: 'https://ex.test/race-backfill', guid: 'g-race-backfill', date: 'Mon, 01 Jan 2024 00:00:00 GMT' }
  let description = '短摘要'
  await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' })
    res.end(rss([{ ...item, description }]))
  }, async (base) => {
    await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)
    const itemId = [...store.items.keys()][0]
    assert.equal(store.items.get(itemId).readAt, undefined, '前置条件：该条目未读')

    // 回填这一次写的窗口内，用户把它标成已读（真机上由详情页切换/点击触发）
    armConcurrentRead(store, itemId, RACE_READ_AT)
    description = '完整正文。'.repeat(300)
    await refreshFeeds([base + '/feed.xml'], store, BASE_OPTIONS)

    assert.equal(store.items.get(itemId).summary, description, '前置条件：回填确实发生了')
    assert.equal(store.items.get(itemId).readAt, RACE_READ_AT,
      '回填不得抹掉窗口期内写入的已读态 —— 用户数据被并发写覆盖，正是详情页丢已读的同一类缺陷')
  })
})

test('正文缓存淘汰期间并发标已读：不得用旧快照整体写回（丢失更新）', async () => {
  const store = memoryStore()
  await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' })
    res.end(rss(THREE_ITEMS))
  }, async (base) => {
    const feedUrl = base + '/feed.xml'
    await refreshFeeds([feedUrl], store, BASE_OPTIONS)
    const ids = [...store.items.keys()]
    assert.equal(ids.length, 3)

    // 三条都挂正文缓存（各 1000 字符），抓取时间递增 ⇒ 淘汰从最旧开始（见 selectArticleEvictions）
    for (const [index, id] of ids.entries()) {
      const record = store.items.get(id)
      await store.saveItem(id, {
        ...record,
        article: { fetchedAt: '2024-0' + (index + 1) + '-01T00:00:00.000Z', blocks: [{ kind: 'p', text: 'x'.repeat(1000) }] },
      })
    }
    const oldest = ids[0]
    assert.ok(store.items.get(oldest).article !== undefined, '前置条件：最旧那条有正文缓存')

    // 淘汰这一次写的窗口内，用户把它标成已读
    armConcurrentRead(store, oldest, RACE_READ_AT)
    await refreshFeeds([feedUrl], store, { ...BASE_OPTIONS, maxArticleCacheChars: 1500 })

    assert.equal(store.items.get(oldest).article, undefined, '前置条件：最旧那条的缓存已被淘汰')
    assert.equal(store.items.get(oldest).readAt, RACE_READ_AT,
      '淘汰缓存只能去掉 article，不得抹掉窗口期内写入的已读态（丢失更新）')
  })
})


/* ================= 正文缓存闸门：全局预算（2026-10-11 任务 9） ================= */

/**
 * 起三个源各一条，各自挂 1000 字符的正文缓存，抓取时间**逐源递进**（源 1 最旧）。
 * 返回 [[feedUrl, itemId] × 3]。
 *
 * 为什么用三个**独立**的 HTTP 源而不是一个源里三条：分家的缺陷正落在「跨源」这一层 ——
 * 单源的用例在按源清算的旧实现下全绿，只有真的让三个源各背一份预算才抓得到。
 */
async function seedThreeFeedsWithArticle(store) {
  const seeded = []
  for (const n of [1, 2, 3]) {
    const item = { title: 't' + n, link: 'https://ex.test/g' + n, guid: 'g' + n, date: 'Mon, 0' + n + ' Jan 2024 00:00:00 GMT' }
    await withServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/rss+xml' })
      res.end(rss([item]))
    }, async (base) => {
      const feedUrl = base + '/feed.xml'
      const [outcome] = await refreshFeeds([feedUrl], store, BASE_OPTIONS)
      assert.equal(outcome.added, 1, '前置条件：每个源各抓到一条')
      const itemId = [...store.items.entries()].find(([, record]) => record.feedId === feedUrl)[0]
      seeded.push([feedUrl, itemId])
    })
  }
  for (const [index, [, itemId]] of seeded.entries()) {
    await store.saveItem(itemId, {
      ...store.items.get(itemId),
      article: { fetchedAt: '2024-0' + (index + 1) + '-01T00:00:00.000Z', blocks: [{ kind: 'p', text: 'x'.repeat(1000) }] },
    })
  }
  return seeded
}

const cachedIds = (store) =>
  [...store.items.entries()].filter(([, record]) => record.article !== undefined).map(([id]) => id)

test('全局预算：每源都没超上限，但合计超了 ⇒ 必须跨源清（按源清算的漏网形态）', async () => {
  const store = memoryStore()
  const feeds = await seedThreeFeedsWithArticle(store)
  assert.equal(cachedIds(store).length, 3, '前置条件：三个源各有一条正文缓存')

  // 每源 1000 字符，上限 1500：按**每源**算，任一源都没超（1000 < 1500）⇒ 逐源清算一条都不清。
  // 全局预算下合计 3000 > 1500 ⇒ 清到只剩一条。
  await refreshFeeds(feeds.map(([url]) => url), store, { ...BASE_OPTIONS, maxArticleCacheChars: 1500 })

  assert.equal(cachedIds(store).length, 1,
    '合计超上限就得清：按源清算会让三个源各留一份，合计是上限的两倍')
  assert.equal(store.items.size, 3, '清缓存不得删条目')
})

test('全局预算：清掉的是跨源最旧的那条，不能只盯着清单里的某一个源', async () => {
  const store = memoryStore()
  const feeds = await seedThreeFeedsWithArticle(store)
  const [oldestUrl, oldestId] = feeds[0]
  const [, newestId] = feeds[2]

  await refreshFeeds(feeds.map(([url]) => url), store, { ...BASE_OPTIONS, maxArticleCacheChars: 1500 })

  const survivors = cachedIds(store)
  assert.equal(survivors.length, 1)
  assert.ok(!survivors.includes(oldestId),
    '源 ' + oldestUrl + ' 的缓存抓取时间最旧 ⇒ 第一个被清，跨源清算必须看得见别的源')
  assert.ok(survivors.includes(newestId), '最新的那条必须留下')
})

test('全局预算：合计在预算内时一条都不清（清缓存是降级，不该在没必要时发生）', async () => {
  const store = memoryStore()
  const feeds = await seedThreeFeedsWithArticle(store)
  await refreshFeeds(feeds.map(([url]) => url), store, { ...BASE_OPTIONS, maxArticleCacheChars: 5000 })
  assert.equal(cachedIds(store).length, 3, '合计 3000 ≤ 预算 5000 ⇒ 不动任何一条')
  assert.equal(store.items.size, 3)
})

test('全局预算：上限 <= 0 表示未配置，一条都不清（不是「整份清空」）', async () => {
  const store = memoryStore()
  const feeds = await seedThreeFeedsWithArticle(store)
  await refreshFeeds(feeds.map(([url]) => url), store, { ...BASE_OPTIONS, maxArticleCacheChars: 0 })
  assert.equal(cachedIds(store).length, 3,
    '上限 0 视为未配置：把用户的正文缓存整份清空是静默丢数据，不是限流')
  await refreshFeeds(feeds.map(([url]) => url), store, { ...BASE_OPTIONS, maxArticleCacheChars: -1 })
  assert.equal(cachedIds(store).length, 3, '负上限同理')
})


/**
 * ── 刷新调度：按陈旧度取源（2026-10-11 任务 10）────────────────────────────────────
 *
 * 病象：每一轮都抓**全部**源。200 源 / 并发 5 / 单源超时 15s ⇒ 最坏一轮 200 × 15 ÷ 5 = 600s
 * （spec §3、§6）。修法是把「这一轮抓哪些源」交给陈旧度排序，每轮只抓最旧的 K 个。
 *
 * **有界默认值之所以安全，唯一理由是「排序按陈旧度」**：这一轮没被选中的源，下一轮一定是
 * 最旧的那批，所以它一定会在有限轮次内被选中 —— 没有任何源会被永久跳过。
 * 下面第三条用例钉的就是这条旋转不变式（也是本任务真正的验收点，不是「选出 K 个」这个动作）。
 */

test('selectStalestFeeds：按 lastAttemptedAt ?? lastFetchedAt 升序取最旧的 K 个，未抓过的排最前（无限陈旧）', () => {
  // 键是「上次**尝试**」而非「上次成功」（Task 10 修复轮 1，评审实测）：永久失败的源只有前者，
  // 只看成功会让失败源永远最旧、≥K 个时永久霸占每轮窗口。下面这条夹具没有 lastAttemptedAt，
  // 所以它证明的是**回落**那一半；「失败的尝试也盖时间」由文件末的真装配用例钉。
  const feeds = [
    ['c', { url: 'c', lastFetchedAt: '2026-10-03T00:00:00.000Z' }],
    ['a', { url: 'a' }],
    ['b', { url: 'b', lastFetchedAt: '2026-10-01T00:00:00.000Z' }],
    ['d', { url: 'd', lastFetchedAt: '2026-10-02T00:00:00.000Z' }],
  ]

  assert.deepEqual(selectStalestFeeds(feeds, 2), ['a', 'b'],
    '未抓过的（a）必须先于所有抓过的：没抓过 = 无限陈旧')
  assert.deepEqual(selectStalestFeeds(feeds, 3), ['a', 'b', 'd'], '再往上是抓取时间最早的')
  assert.equal(selectStalestFeeds(feeds, 1).length, 1, 'limit=1 只给一个')
  assert.deepEqual(selectStalestFeeds([], 5), [], '没有源就返回空（不得凭空造 id）')
})

test('selectStalestFeeds：limit ≥ 源数时返回全部，一个都不许丢', () => {
  const feeds = [
    ['a', { url: 'a' }],
    ['b', { url: 'b', lastFetchedAt: '2026-10-01T00:00:00.000Z' }],
    ['c', { url: 'c', lastFetchedAt: '2026-10-02T00:00:00.000Z' }],
  ]
  const all = selectStalestFeeds(feeds, 3)
  assert.deepEqual([...all].sort(), ['a', 'b', 'c'], 'limit 恰好等于源数 ⇒ 全部（相等也不许裁）')
  assert.equal(selectStalestFeeds(feeds, 99).length, 3, 'limit 更大 ⇒ 全部，不得返回 undefined 或重复 id')
  assert.equal(new Set(selectStalestFeeds(feeds, 99)).size, 3, '不得重复同一个源')
})

test('selectStalestFeeds：上限 <= 0 视为「未配置」⇒ 返回全部，不许解读成「一个都不抓」', () => {
  // 为什么是「全部」而不是「空」：空 = 每一轮都不抓任何源 ⇒ 所有源永久停更，
  // 那是**静默的全量停摆**，比「上限没配上」这句话严重得多（与 maxArticleCacheChars ≤ 0
  // 同一条纪律：非法上限一律回落到安全那一边，不制造破坏性行为）。
  const feeds = [
    ['a', { url: 'a' }],
    ['b', { url: 'b', lastFetchedAt: '2026-10-01T00:00:00.000Z' }],
  ]
  // 断言**具体是哪些 id**（不只是长度）：这条守卫内部一旦换了顺序（比如把「非法上限」那半
  // 挪到别的分支里），只断言长度的版本照样绿 —— 它看不见「谁被返回了」。
  const all = ['a', 'b']
  assert.deepEqual(selectStalestFeeds(feeds, 0), all, '0 不许解释成「这一轮一个都不抓」')
  assert.deepEqual(selectStalestFeeds(feeds, -1), all, '负上限同理')
  assert.deepEqual(selectStalestFeeds(feeds, Number.NaN), all, 'NaN 上限同样回落到安全侧')
  assert.deepEqual(selectStalestFeeds(feeds, Number.POSITIVE_INFINITY), all, '无穷大上限同理')
})

test('陈旧度调度的饥饿不变式：源数 > K 时，连续轮次内每个源都会被选中（旋转覆盖全部）', () => {
  // 这条是本任务的核心判据：**有界默认值**只有在「没被选中的下一轮必被选中」时才成立。
  // 5 个源、K=2：一轮全抓的实现会一次抓 5 个，而这条用例要求每一轮 ≤ 2 ——
  // 于是「有界」与「不饿死」必须同时成立，缺一条都翻红。
  const ids = ['a', 'b', 'c', 'd', 'e']
  let feeds = ids.map((id) => [id, { url: id }])
  const seen = new Set()
  for (let round = 0; round < 3; round += 1) {
    const picked = selectStalestFeeds(feeds, 2)
    assert.ok(picked.length <= 2, '第 ' + round + ' 轮最多抓 K=2 个，实际 ' + picked.length)
    for (const id of picked) seen.add(id)
    // 抓取成功：被选中的源拿到本轮时间戳（未被选中的保持原样 = 下一轮更旧）
    feeds = feeds.map(([id, record]) => picked.includes(id)
      ? [id, { ...record, lastFetchedAt: '2026-10-11T00:00:0' + round + '.000Z' }]
      : [id, record])
  }
  assert.deepEqual([...seen].sort(), ids,
    'K=2 抓 5 个源，3 轮内必须覆盖全部 —— 只要有一个源永远选不中，有界默认值就不能接受')
})


/**
 * 起 count 个各含一条的本地源；hits 记录**实际收到请求的源编号**。
 * 为什么每个源一台服务器：请求落在哪台服务器上就是「哪个源被抓了」的直接证据。
 */
async function startFeedServers(count, hits, options = {}) {
  const started = []
  for (let n = 1; n <= count; n += 1) {
    const server = createServer(async (_req, res) => {
      hits.push(n)
      // A4 的「在途」窗口要确定：把响应挂在服务端，由用例显式放行，不靠 sleep 赌机器速度。
      if (options.gate !== undefined) await options.gate.promise
      // A6 要一个可控坏掉的源：读用例自己的可变状态，恢复后同一台服务器即可回 200。
      if (options.fail !== undefined && options.fail(n)) {
        res.writeHead(500)
        res.end('boom')
        return
      }
      res.writeHead(200, { 'content-type': 'application/rss+xml' })
      res.end(rss([{
        title: '第' + n + '源', link: 'https://ex.test/f' + n, guid: 'g' + n,
        date: 'Mon, 01 Jan 2024 00:00:00 GMT',
      }]))
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    started.push({ server, url: 'http://127.0.0.1:' + server.address().port + '/feed.xml' })
  }
  return started
}

/**
 * 真装配：让 `refreshNow` 在真存储（真 sqlite + 真 config.json）上跑起来。
 *
 * 为什么非走到这一层：判据是「一轮最多抓 K 个源」，而 K 是在 `refreshNow` 里读的配置。
 * 只在 `tests/` 里断言 `selectStalestFeeds` 挑对了 K 个，恰恰漏掉本任务最可能失效的一段 ——
 * 「挑出来的子集有没有真的交给 `refreshFeeds`」（挑选对了却没接线 = 200 源照样一轮全抓）。
 * 仓库里有过「全套测试全绿而插件在 DSH 里是坏的」，所以这条接线必须有断言看着。
 *
 * $DSH_HOME 同时设 USERPROFILE：本机实际装的那个 storage-paths 实现优先读 USERPROFILE
 * （%USERPROFILE%\\.dsh），官方那版读 $DSH_HOME —— 两个实现都要落到同一个临时目录，
 * 判据才是「刷新调度」而不是「这台机器装的是哪个版本的路径算法」。用例结束一律复原。
 */
async function withRealRefresh(feedsPerRound, run) {
  const home = mkdtempSync(join(tmpdir(), 'rss-refresh-round-'))
  const savedHome = process.env.DSH_HOME
  const savedUserProfile = process.env.USERPROFILE
  process.env.DSH_HOME = home
  process.env.USERPROFILE = home
  const hits = []
  const disposers = []
  let handler
  let started = []
  try {
    started = await startFeedServers(3, hits)
    const ctx = {
      logger: { info: () => {}, warn: () => {} },
      effect: (callback) => { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
      webServer: { register: (route) => { handler = route.handler; return () => { handler = undefined } } },
      tools: { register: () => () => {} },
      on: () => () => {},
    }
    apply(ctx, {
      feeds: started.map((entry) => entry.url),
      // 0 = 不节流（默认 10 分钟会把第二轮拦掉）；启动刷新保持开启，第一轮就发生在 apply 里
      minRefreshIntervalMs: 0,
      refreshOnStart: true,
      timeoutMs: 5000,
      refreshFeedsPerRound: feedsPerRound,
    })
    // 等启动那一轮真的跑完：判据是本插件自己写的那行「刷新完成」（log() 在 refreshOne 全部
    // 返回之后同步落盘）。轮询 config.json 或 sleep 都是在赌时间，而这条是**因果信号**。
    await waitForCompletedRounds(home, 1)
    // feedIds 暴露源的真实 URL（= feed id）：单源刷新的端点载荷要的就是它，用例不该去 parse config.json。
    return await run({ hits, handler, home, feedIds: started.map((entry) => entry.url) })
  } finally {
    // 清理失败必须有可见后果：空 catch 正是本仓库记过的事故形状（吞掉失败 ⇒ 域句柄泄漏）。
    // 这里不 rethrow —— 在 finally 里抛会顶掉真正的断言失败，反而更难查。
    for (const dispose of disposers) {
      try { await dispose() } catch (error) { console.error('清理装配失败（不影响断言）：', error) }
    }
    for (const entry of started) await new Promise((resolve) => entry.server.close(resolve))
    rmSync(home, { recursive: true, force: true })
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    if (savedUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedUserProfile
  }
}

/**
 * 等 `rounds` 轮刷新**跑完落库**：数当天日志里的「刷新完成」行。
 *
 * 为什么不用 sleep：这台机器上跑测试时启动刷新可能还没落完，sleep 的时长就是在赌机器速度
 * （本仓库记过 sleep 型断言的坑）。为什么不用 config.json 的 lastFetchedAt：K=1 时一轮只
 * 抓一个源，等「全部源都有时间戳」要等到第 3 轮，信号是错的。
 */
function waitForCompletedRounds(home, rounds) {
  const root = join(home, 'storages', 'rss-reader')
  return (async () => {
    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
      let done = 0
      try {
        for (const name of readdirSync(root)) {
          if (!name.startsWith('reader-') || !name.endsWith('.log')) continue
          done += readFileSync(join(root, name), 'utf8').split('刷新完成').length - 1
        }
      } catch (error) {
        // 日志目录还没建出来是启动早期的正常状态，不是失败；其余错误必须可见
        if (error?.code !== 'ENOENT') console.error('读刷新日志失败：', error)
      }
      if (done >= rounds) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error('等 ' + rounds + ' 轮刷新完成超时（20s）—— 刷新很可能压根没跑起来')
  })()
}

/**
 * 通过插件的真 HTTP 路由触发一轮 refresh（与客户端走的是同一条路）。
 *
 * payload 缺省为空对象 = 轮转刷新；带 `refreshFeedId` 时走单源刷新 —— 端点 → lifecycle →
 * 抓取这条链在测试里都必须是真件，否则「端点把目标透传下去」没有任何断言看着。
 */
async function requestRefresh(handler, payload = {}) {
  const request = {
    method: 'POST',
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ endpoint: 'refresh', payload })) },
  }
  // `once`：refresh 现在是可中止端点（响应断开即中止），HTTP 壳会在响应上挂一个 close 监听。
  const response = {
    status: 0, body: '', writableEnded: false,
    writeHead(status) { this.status = status },
    end(body) { this.writableEnded = true; this.body = body },
    once() { return this },
  }
  await handler(request, response)
  return response
}

test('refreshNow 每轮只抓 refreshFeedsPerRound 个源，且下一轮换一批（接线 + 旋转）', async () => {
  await withRealRefresh(1, async ({ hits, handler, home }) => {
    assert.deepEqual(hits, [1], 'K=1 的第一轮只许抓一个源，实际 ' + JSON.stringify(hits))
    assert.equal(typeof handler, 'function', '前置条件：HTTP 路由必须注册上，否则第二轮无从触发')

    // requestRefresh 是 await 到底的（dispatch → refreshNow → await inFlight），
    // 所以它返回时这一轮已经落完库，hits 是稳定的。
    const response = await requestRefresh(handler)
    assert.equal(response.status, 200, 'refresh 端点应当正常返回')
    // M4 02 的 X/Y 口径：这一轮只摸了 3 个源里的 1 个。断言写在**端点回包**上而不是从 hits 推，
    // 因为界面看到的就是这个数 —— 把它写成 total（=3）会让人以为一轮抓完了全部源。
    const envelope = JSON.parse(response.body)
    assert.deepEqual(envelope.value.refresh, { outcome: 'ran', attempted: 1, total: 3 },
      '本轮尝试 X/Y：X 是本轮选中的源数（K=1），Y 是本轮开始时的订阅数（3）')
    assert.equal(envelope.value.refreshed, true, '真抓了 ⇒ refreshed 为真')
    assert.deepEqual(hits, [1, 2],
      '第二轮必须抓**另一个**源（第一轮抓过的已不再最旧）；' +
      '若这里变成 [1,1,1] 就是「总是抓同一个源」，与本任务的不变式正相反')

    // 第三轮再换一个：三轮覆盖三个源 = 旋转真的在转
    await requestRefresh(handler)
    assert.deepEqual(hits, [1, 2, 3], '第三轮抓到最后一个没抓过的源')

    const feeds = JSON.parse(readFileSync(join(home, 'storages', 'rss-reader', 'config.json'), 'utf8')).feeds ?? {}
    assert.equal(Object.keys(feeds).length, 3, '整整三轮下来，三个源都必须还在订阅表里（不许因为没被选中而被丢）')
    assert.equal(hits.length, 3, '三轮恰好三次请求：既没漏抓也没把没选中的源捎上')
  })
})

/**
 * FR-02 A1 的**唯一真装配证据**：端点 → lifecycle → 抓取整条链都是真件。
 *
 * 其余 A1 用例直接驱动 `createLifecycle`，证明的是「lifecycle 收下 feedId 后只抓一个源」；
 * 本票新增的端点入参（refreshFeedId）如果没被透传下去，那些用例仍然全绿，而界面上点「刷新」
 * 会退回轮转、把别的源也抓一遍。所以这里必须走 `apply` 注册出来的真 HTTP 路由。
 */
test('FR-02 A1（真装配·端点）：refresh 带 refreshFeedId 时只请求目标源，attempted=1 / total=3', async () => {
  await withRealRefresh(3, async ({ hits, handler, feedIds }) => {
    assert.equal(typeof handler, 'function', '前置条件：refresh 的 HTTP 路由必须注册上')
    // 启动那一轮按 K=3 把三个源都抓过一遍；之后新增的命中必须只属于目标源。
    assert.deepEqual([...hits].sort(), [1, 2, 3], '前置：启动轮抓满三个源')
    const before = hits.length

    const response = await requestRefresh(handler, { refreshFeedId: feedIds[1] })
    assert.equal(response.status, 200, '单源刷新端点应当正常返回')
    const envelope = JSON.parse(response.body)
    assert.deepEqual(envelope.value.refresh, { outcome: 'ran', attempted: 1, total: 3 },
      '单源轮：X=1（只摸目标源），Y=本轮开始时的订阅数 3')
    assert.equal(envelope.value.refreshed, true, '真发起了抓取 ⇒ refreshed 为真')
    assert.deepEqual(hits.slice(before), [2],
      '只有源 2 收到请求；源 1 / 3 必须零命中 —— 命中就是端点没把 refreshFeedId 透传下去、退回了轮转')
  })
})

test('refreshFeedsPerRound 的默认值必须是个具体条数（0 / Infinity = 把「一轮 600s」放回来）', () => {
  // 这条守的不是「20」这个数，而是**缺陷不许以默认值的形式复现**：selectStalestFeeds 把
  // 0 / NaN 解读成「未配置 ⇒ 抓全部」（安全侧），所以默认值一旦被改成 0 或 Infinity，
  // 全量抓取就悄悄回来了，而所有别的用例都照样绿 —— 那是本任务最容易被回退的形态。
  const parsed = Config({ feeds: [] })
  assert.ok(Number.isFinite(parsed.refreshFeedsPerRound), '默认值必须有限，不得是 Infinity')
  assert.ok(parsed.refreshFeedsPerRound > 0, '默认值必须 > 0；0 在调度里等于「每轮抓全部」')
  // 改动这个数 = 产品决策（见 src/config.ts 的注释：20 是起点值）。改了就同步改这里，
  // 让「默认调度有多宽」这件事在 diff 里看得见，而不是藏在一个 schema 字面量里。
  assert.equal(parsed.refreshFeedsPerRound, 20, '默认每轮 20 源；要改就带着实测证据一起改')
})

/**
 * ── 失败源不得饿死健康源（2026-10-11 修复轮 1，评审实测抓出的真缺陷）─────────────────
 *
 * 病象：调度若只看「上次成功抓取」（lastFetchedAt），**永久失败**的源永远拿不到那个时间戳，
 * 于是永远钉在「无限陈旧」那一端。这类源一旦 ≥ 每轮上限 K，每一轮选中的就是同一批失败源，
 * 所有健康源从此再也抓不到 —— 连 force 也救不回来（force 只绕节流、不绕轮转）。
 *
 * 下面第一条是纯函数层的复刻（含每轮的写规则）：它把 S ≥ K 这个形状直接钉死；
 * 第二条走真装配（真 sqlite + 真 config.json + 真 HTTP 路由 + 3 台真源，其中 1 台恒 500），
 * 证明「修法真的接在失败分支上」—— 纯函数层怎么改都测不到这一点。
 */
test('永久失败的源不得饿死健康源：S ≥ K 时每一轮都还能抓到新的健康源（复刻真实写规则）', () => {
  /**
   * 复刻 refreshOne 的写规则：选中的源**无论成败都盖 lastAttemptedAt**，只有成功才盖 lastFetchedAt。
   * 键一律照 selectStalestFeeds 的口径取，不另写一套 —— 否则测的只是这份复刻自己的理解。
   */
  const drive = (total, failing, limit, rounds) => {
    const ids = Array.from({ length: total }, (_, index) => 'f' + index)
    const broken = new Set(ids.slice(0, failing))
    let feeds = ids.map((id) => [id, { url: id }])
    const covered = new Set()
    for (let round = 0; round < rounds; round += 1) {
      const picked = selectStalestFeeds(feeds, limit)
      assert.ok(picked.length <= limit, '第 ' + round + ' 轮不得超过上限 K=' + limit)
      const stamp = '2026-10-12T00:' + String(round).padStart(2, '0') + ':00.000Z'
      feeds = feeds.map(([id, record]) => {
        if (!picked.includes(id)) return [id, record]
        if (broken.has(id)) return [id, { ...record, lastAttemptedAt: stamp }]
        covered.add(id)
        return [id, { ...record, lastFetchedAt: stamp, lastAttemptedAt: stamp }]
      })
    }
    return covered.size
  }

  // 形状一：S ≥ K（20 个永久失败 / K=20）。这正是旧排序键下「每一轮选中同一批失败源」的形状。
  assert.equal(drive(200, 20, 20, 60), 180,
    '20 个永久失败 + K=20：60 轮内 180 个健康源必须全部被抓到（旧实现是 0/180 的永久停摆）')
  // 形状二：源数刚好 3、1 个永久失败、K=1 —— 真装配用例用的就是这个形状
  assert.equal(drive(3, 1, 1, 10), 2,
    '3 源 / 1 个永久失败 / K=1：10 轮内另外 2 个健康源必须都被抓到（旧实现是 0/2）')
  // 形状三：失败源少于 K ⇒ 旧实现也能过（防这条新判据把「本来就行」的情形测反）
  assert.equal(drive(200, 5, 20, 60), 195, '5 个永久失败 / K=20：健康源同样要全覆盖')
  // 形状四：0 个失败 ⇒ 健康路径回归（与恢复全绿那条用例同形）
  assert.equal(drive(200, 0, 20, 20), 200, '没有失败源时，20 轮覆盖全部 200 个')
})

test('真装配：1 个源恒 500 时，K=1 的轮转仍能摸到另外两个健康源（失败分支必须盖尝试时间）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rss-refresh-broken-'))
  const savedHome = process.env.DSH_HOME
  const savedUserProfile = process.env.USERPROFILE
  process.env.DSH_HOME = home
  process.env.USERPROFILE = home
  const hits = []
  const disposers = []
  let handler
  let broken /** 第一台服务器恒 500 */
  let healthy = [] /** ⚠️ 必须自己关：startFeedServers 只负责起（关是调用方的事，见 withRealRefresh） */
  try {
    broken = createServer((_req, res) => { hits.push('broken'); res.writeHead(500); res.end('boom') })
    await new Promise((resolve) => broken.listen(0, '127.0.0.1', resolve))
    const brokenUrl = 'http://127.0.0.1:' + broken.address().port + '/feed.xml'
    healthy = await startFeedServers(2, hits)
    const ctx = {
      logger: { info: () => {}, warn: () => {} },
      effect: (callback) => { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
      webServer: { register: (route) => { handler = route.handler; return () => { handler = undefined } } },
      tools: { register: () => () => {} },
      on: () => () => {},
    }
    // 失败源**放在最前**：它因此是「从未尝试过」那批里最靠前的，第一轮必然被选中并失败。
    // 若失败分支不盖尝试时间，它之后每一轮都还是最旧的 ⇒ 永久霸占 K=1 的窗口。
    apply(ctx, {
      feeds: [brokenUrl, ...healthy.map((entry) => entry.url)],
      minRefreshIntervalMs: 0,
      refreshOnStart: true,
      timeoutMs: 5000,
      refreshFeedsPerRound: 1,
    })
    await waitForCompletedRounds(home, 1)
    assert.deepEqual(hits, ['broken'], '第一轮：失败源最旧，先抓它（且它失败了）')

    await requestRefresh(handler)
    assert.deepEqual(hits, ['broken', 1],
      '第二轮必须换人：失败的尝试也要盖尝试时间，否则它会永远霸占 K=1 的窗口')
    await requestRefresh(handler)
    assert.deepEqual(hits, ['broken', 1, 2], '第三轮抓到第二个健康源 —— 两个健康源 3 轮内全覆盖')
    await requestRefresh(handler)
    assert.equal(hits[3], 'broken', '第四轮回到失败源（它是这三个里最久没试过的）—— 失败源同样不被饿死')
  } finally {
    for (const dispose of disposers) {
      try { await dispose() } catch (error) { console.error('清理装配失败（不影响断言）：', error) }
    }
    if (broken !== undefined) await new Promise((resolve) => broken.close(resolve))
    for (const entry of healthy) await new Promise((resolve) => entry.server.close(resolve))
    rmSync(home, { recursive: true, force: true })
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    if (savedUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedUserProfile
  }
})



/* ──────────────────── M4 02：连败计数与恢复（真编排） ──────────────────── */
/**
 * 判据落在`refreshFeeds`这一层而不是`applyFeedIntent`单测里，因为「累计」是**跨轮次**的事实：
 * 单测只能证明一次合并的算术，证明不了「第二轮真的读到了第一轮存下的计数」。
 */
test('M4 02：连续两轮失败累计到 2，恢复成功后清零并清掉横幅', async () => {
  const store = memoryStore()
  const url = 'https://flaky.example/feed.xml'
  await store.saveFeed(url, { url })
  let mode = 'fail'
  const fetchFeedImpl = async () => (mode === 'fail'
    ? { kind: 'failed', reason: 'HTTP 502' }
    : { kind: 'ok', finalUrl: url, body: rss([{ title: 'a', link: 'https://ex.test/a', guid: 'g1', date: 'Mon, 01 Jan 2024 00:00:00 GMT' }]) })
  const options = { ...BASE_OPTIONS, fetchFeedImpl }

  await refreshFeeds([url], store, options)
  assert.equal(store.feed(url).failureCount, 1, '第一次失败记 1')
  assert.equal(store.feed(url).lastFailure, 'HTTP 502', '原因如实记录')
  assert.equal(store.feed(url).lastFetchedAt, undefined, '一直失败 ⇒ 从未成功')

  await refreshFeeds([url], store, options)
  assert.equal(store.feed(url).failureCount, 2, '连续失败必须累计（恒为 1 的实现要被抓住）')

  mode = 'ok'
  await refreshFeeds([url], store, options)
  const recovered = store.feed(url)
  assert.equal(recovered.failureCount, 0, '成功（200）必须清零连败')
  assert.equal(recovered.lastFailure, undefined, '成功必须清掉横幅')
  assert.equal(typeof recovered.lastFetchedAt, 'string', '成功之后才有「上次成功」时间')

  // 再坏一次：从 0 重新数到 1（清零不是「永久免疫」）
  mode = 'fail'
  await refreshFeeds([url], store, options)
  assert.equal(store.feed(url).failureCount, 1, '清零后再失败从 1 开始数')
})


/* ──────────────── P2-1：单源持久化失败隔离（2026-11-15） ──────────────── */
test('P2-1 单源存储写失败只降级该源：其余源照常出、整轮不 reject', async () => {
  const store = strictMemoryStore()
  await withServer(serveFeed(THREE_ITEMS), async (base) => {
    const good = base + '/good.xml'
    const bad = base + '/bad.xml'
    await store.saveFeed(good, { url: good })
    await store.saveFeed(bad, { url: bad })
    const originalSaveItem = store.saveItem
    store.saveItem = async (id, record) => {
      if (record.feedId === bad) throw new Error('模拟磁盘写失败')
      return originalSaveItem(id, record)
    }
    // 不 catch：判据就是「refreshFeeds 不 reject」——reject 会让本用例直接红。
    const outcomes = await refreshFeeds([good, bad], store, { ...BASE_OPTIONS, refreshConcurrency: 1 })
    assert.equal(outcomes.length, 2, '两个源都要有 outcome（不许因为一个失败丢掉另一个）')
    assert.equal(outcomes[0].status, 'added')
    assert.equal(outcomes[1].status, 'failed')
    assert.match(outcomes[1].reason, /存储写入失败/)
    assert.equal([...store.items.values()].filter((record) => record.feedId === good).length, 3,
      '健康源的三条必须都入库（整轮不许被一个源的磁盘错误掀翻）')
  })
})

test('P2-1 刷新途中退订该源：按失败返回、不抛错、不留孤儿条目/游标', async () => {
  const store = strictMemoryStore()
  const victim = 'https://victim.example/feed'
  const other = 'https://other.example/feed'
  await store.saveFeed(victim, { url: victim })
  await store.saveFeed(other, { url: other })
  // 抓取窗口内用户退订：与 endpoints.removeFeed 的 deleteSubscription 同一动作（条目此时还没写）。
  const fakeFetch = async (url) => {
    if (url === victim) await store.deleteSubscription(victim)
    return { kind: 'ok', body: rss(THREE_ITEMS), finalUrl: url }
  }
  const outcomes = await refreshFeeds([victim, other], store, {
    ...BASE_OPTIONS, refreshConcurrency: 1, fetchFeedImpl: fakeFetch,
  })
  assert.equal(outcomes[0].status, 'failed', '已退订的源本轮按失败返回，而不是把整轮打成异常')
  assert.match(outcomes[0].reason, /订阅已在抓取期间移除/)
  assert.equal(outcomes[1].status, 'added', '另一个源照常入库')
  assert.equal([...store.items.values()].filter((record) => record.feedId === victim).length, 0,
    '已退订源不许留下孤儿条目（updateFeed 抛错前写进去的那些）')
  assert.equal(store.cursors.has(victim), false, '已退订源不许留下孤儿游标')
})


test('P3-4 非法保留上限（0）不制造破坏：不裁剪、不清空去重窗口', async () => {
  const store = strictMemoryStore()
  await withServer(serveFeed(THREE_ITEMS), async (base) => {
    const feedUrl = base + '/feed.xml'
    await store.saveFeed(feedUrl, { url: feedUrl })
    const options = { ...BASE_OPTIONS, maxItemsPerFeed: 0, maxSeenPerFeed: 0 }
    const first = await refreshFeeds([feedUrl], store, options)
    assert.equal(first[0].added, 3)
    assert.equal(store.items.size, 3, '上限 0 = 未配置，不许把条目删光')
    assert.equal(store.cursor(feedUrl).seen.length, 3, '上限 0 = 不截断去重窗口')
    const second = await refreshFeeds([feedUrl], store, options)
    assert.equal(second[0].added, 0, '去重窗口还在 ⇒ 第二轮不许重复新增')
  })
})

/* ──────────────────── FR-02：单源刷新（ticket 01 Host） ──────────────────── */

/**
 * 真装配（lifecycle 面）：真 sqlite + 真 config.json + 3 台本地源，直接驱动 createLifecycle。
 *
 * 为什么不复用 withRealRefresh：apply 不交出 session，而本票要断言的 `refreshNow({ feedId })`
 * 还没有端点入口（端点透传属于 02 票）。这里保留生产同一条装载链（start 建库、读 config.json、
 * 真 refreshFeeds），只把调用面换成 createLifecycle 的接口——判据仍是「哪台源真的收到了请求」。
 */
async function withRealLifecycle(options, run) {
  const home = mkdtempSync(join(tmpdir(), 'rss-refresh-single-'))
  const savedHome = process.env.DSH_HOME
  const savedUserProfile = process.env.USERPROFILE
  process.env.DSH_HOME = home
  process.env.USERPROFILE = home
  const hits = []
  let started = []
  let lc
  try {
    started = await startFeedServers(3, hits, options)
    const storagesRoot = join(home, 'storages', 'rss-reader')
    mkdirSync(storagesRoot, { recursive: true })
    const configFile = join(storagesRoot, 'config.json')
    const feeds = Object.fromEntries(started.map((entry, index) => [
      entry.url, { url: entry.url, title: '源 ' + (index + 1) },
    ]))
    // 走生产同一条写入口：手写 JSON 会绕过 ReaderConfigFile 的写前校验，夹具形状一旦漂移
    // （folders 并集、version 硬相等）就只有真实装载路径会炸，测试却照样绿。
    writeConfigFile(configFile, { version: 1, feeds })
    const lines = []
    lc = createLifecycle({
      config: Config({
        feeds: [],
        refreshOnStart: options?.refreshOnStart ?? false,
        minRefreshIntervalMs: options?.minRefreshIntervalMs ?? 0,
        refreshFeedsPerRound: options?.feedsPerRound ?? 3,
      }),
      storagesRoot,
      configFile,
      log: (line) => lines.push(line),
      summarize: (outcomes) => '刷新完成，共 ' + outcomes.length + ' 源',
    })
    // start 内部会 await 启动刷新（refreshOnStart=true 时），所以它返回即已落定 —— 无需轮询日志。
    await lc.start()
    return await run({ hits, lc, home, lines, feedIds: started.map((entry) => entry.url) })
  } finally {
    // 闸门没放行时服务器会一直挂着响应，close 永远等不到回调；清理路径先放行。
    options?.gate?.release?.()
    if (lc !== undefined) {
      try { await lc.stop() } catch (error) { console.error('清理装配失败（不影响断言）：', error) }
    }
    for (const entry of started) await new Promise((resolve) => entry.server.close(resolve))
    rmSync(home, { recursive: true, force: true })
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    if (savedUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedUserProfile
  }
}

test('FR-02 A1：单源刷新只请求目标源（attempted=1 / total=3），其余源零命中', async () => {
  await withRealLifecycle({ feedsPerRound: 3 }, async ({ hits, lc, feedIds }) => {
    const run = await lc.refreshNow({ feedId: feedIds[1] })
    assert.deepEqual(run, { outcome: 'ran', attempted: 1, total: 3 },
      '单源轮：X=1（只摸目标源），Y=本轮开始时的订阅数 3')
    assert.deepEqual(hits, [2], '只有源 2 收到请求；源 1 / 3 必须零命中（命中就是还在走轮转）')

    const records = new Map(lc.ready().listFeeds())
    assert.notEqual(records.get(feedIds[1]).lastAttemptedAt, undefined, '目标源的尝试时间要盖上')
    assert.equal(records.get(feedIds[0]).lastAttemptedAt, undefined, '未被选中的源不许被摸')
    assert.equal(records.get(feedIds[2]).lastAttemptedAt, undefined, '未被选中的源不许被摸')
  })
})

test('FR-02 A3：同源 30s 内第二次被 throttled（force 也不绕），另一源同刻仍可刷新', async () => {
  await withRealLifecycle({ feedsPerRound: 3 }, async ({ hits, lc, feedIds }) => {
    const first = await lc.refreshNow({ feedId: feedIds[0] })
    assert.equal(first.outcome, 'ran', '第一次单源刷新应当真的发起抓取')
    assert.deepEqual(hits, [1])

    // force 只绕轮转的 lastCompletedAt 节流，**不**绕单源冷却（spec §3.3）。
    const second = await lc.refreshNow({ feedId: feedIds[0], force: true })
    assert.equal(second.outcome, 'throttled', '同源 30s 内第二次必须被单源冷却拦下')
    assert.equal(second.attempted, 0, '被节流 = 一个请求都没发')
    assert.equal(second.total, 3, '被节流也要给分母')
    assert.ok(typeof second.waitMs === 'number' && second.waitMs > 0,
      '被节流要说出还要等多久，实际 ' + JSON.stringify(second))
    assert.ok(second.waitMs <= 30000, '单源冷却是 30s，等待时间不允许超过它')
    assert.deepEqual(hits, [1], '被节流时不许再发请求')

    const other = await lc.refreshNow({ feedId: feedIds[1] })
    assert.equal(other.outcome, 'ran', '冷却按源独立：刷 A 不挡 B')
    assert.deepEqual(hits, [1, 2], '另一源同刻仍可刷新')
  })
})

test('FR-02 A2：单源轮不盖完成钟——随后全量刷新仍 ran（不被单源轮节流）', async () => {
  // refreshOnStart:false + 非零 minRefreshIntervalMs：假若单源轮盖了 lastCompletedAt，
  // 下面这次全量就会被 60s 的轮转节流拦成 throttled —— 那正是本项要防的回归。
  await withRealLifecycle({ feedsPerRound: 3, minRefreshIntervalMs: 60_000 }, async ({ hits, lc, feedIds }) => {
    assert.equal(lc.lastRefreshCompletedAt(), undefined, 'refreshOnStart=false ⇒ 还没有轮转完成时刻')

    const single = await lc.refreshNow({ feedId: feedIds[0] })
    assert.equal(single.outcome, 'ran')
    assert.equal(single.attempted, 1)
    assert.equal(lc.lastRefreshCompletedAt(), undefined,
      '单源轮不许盖「上一轮轮转完成时刻」——它只由轮转轮盖')

    const full = await lc.refreshNow()
    assert.equal(full.outcome, 'ran', '单源轮之后下一次全量仍必须真的发起（不许被单源轮盖上的完成钟节流）')
    assert.equal(full.attempted, 3, '全量轮按 K=3 抓满三个源')
    assert.equal(typeof lc.lastRefreshCompletedAt(), 'number', '全量轮才盖完成钟')
    assert.deepEqual([...hits].sort(), [1, 1, 2, 3], '单源轮抓源 1，全量轮再抓三个源')

    // 轮转节流本身还在：紧接着再来一轮全量必须被拦下（删掉节流不许冒充「修复」）。
    const throttled = await lc.refreshNow()
    assert.equal(throttled.outcome, 'throttled', '全量轮之后紧接着的第二轮全量必须被轮转节流拦下')
    assert.ok(throttled.waitMs > 0)
  })
})

test('FR-02 A6：单源失败记 lastFailure / failureCount+1 且消耗冷却；恢复后 200 清空并置 0', async () => {
  // 源 1 的坏掉/恢复由用例自己的状态驱动；其余两台一直健康。
  const state = { broken: true }
  await withRealLifecycle({
    feedsPerRound: 3,
    fail: (n) => n === 1 && state.broken,
  }, async ({ hits, lc, feedIds }) => {
    const failed = await lc.refreshNow({ feedId: feedIds[0] })
    assert.equal(failed.outcome, 'ran', '抓了但失败仍是一轮 ran（outcome 说的是有没有发起）')
    assert.equal(failed.attempted, 1)
    const record = lc.ready().feed(feedIds[0])
    assert.equal(record.lastFailure, 'HTTP 500', '失败原因要如实落到这个源上')
    assert.equal(record.failureCount, 1, '第一次失败记 1')
    assert.equal(record.lastFetchedAt, undefined, '一直失败 ⇒ 从未成功')
    assert.deepEqual(hits, [1])

    // 失败的尝试同样消耗冷却（与 lastAttemptedAt 同一条纪律）：立刻再点同一源必须被拦下。
    const retry = await lc.refreshNow({ feedId: feedIds[0] })
    assert.equal(retry.outcome, 'throttled', '失败的尝试也要消耗 30s 冷却，否则连点会打成请求风暴')
    assert.deepEqual(hits, [1], '被冷却拦下时一个请求都不发')

    // 恢复之后走全量轮（轮转不过单源冷却），源 1 拿到 200。
    state.broken = false
    const full = await lc.refreshNow()
    assert.equal(full.outcome, 'ran')
    assert.deepEqual([...hits].sort(), [1, 1, 2, 3], '恢复后的全量轮要把三个源都摸一遍')
    const recovered = lc.ready().feed(feedIds[0])
    assert.equal(recovered.lastFailure, undefined, '200 必须清掉横幅')
    assert.equal(recovered.failureCount, 0, '200 必须把连败清零')
    assert.equal(typeof recovered.lastFetchedAt, 'string', '成功之后才有「上次成功」时间')
  })
})

test('FR-02 A4：全量轮在飞时单源请求回 in-flight，且不新增任何请求（不排队）', async () => {
  let release
  const gate = { promise: new Promise((resolve) => { release = resolve }), release: () => release() }
  await withRealLifecycle({ feedsPerRound: 3, gate }, async ({ hits, lc, feedIds }) => {
    const rotation = lc.refreshNow()
    // 等全量轮真的把三个请求都发出去（响应挂在服务端 ⇒ 因果信号，不靠 sleep 赌速度）。
    const deadline = Date.now() + 5000
    while (hits.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.deepEqual([...hits].sort(), [1, 2, 3], '前置条件：全量轮已经发出了三个请求，响应仍未回')

    // 单源请求此刻进来：必须并入在途（等它落定后回 in-flight），而不是排队再抓一次。
    const singlePromise = lc.refreshNow({ feedId: feedIds[1] })
    await new Promise((resolve) => setImmediate(resolve))
    release()
    const single = await singlePromise
    assert.equal(single.outcome, 'in-flight', '全量轮在飞时单源请求必须回 in-flight')
    assert.equal(single.attempted, 0, '没有发起新的抓取')
    assert.equal(single.total, 3, '在途回包也要给分母')

    assert.equal((await rotation).outcome, 'ran')
    assert.deepEqual([...hits].sort(), [1, 2, 3], '排队的实现会让源 2 命中两次；这里必须恰好各一次')
  })
})

test('票04：归属者中止刷新 —— 抓取停止、不写失败记录、不盖完成时间', async () => {
  let release
  const gate = { promise: new Promise((resolve) => { release = resolve }), release: () => release?.() }
  await withRealLifecycle({ feedsPerRound: 3, gate }, async ({ hits, lc, feedIds }) => {
    const controller = new AbortController()
    const pending = lc.refreshNow({ signal: controller.signal })
    const deadline = Date.now() + 5000
    while (hits.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(hits.length, 3, '前置条件：三个源都已发出请求、响应仍挂着')
    controller.abort()
    const run = await pending
    assert.equal(run.outcome, 'ran', '仍按「本轮真的发起过抓取」回报')
    for (const id of feedIds) {
      const record = lc.ready().feed(id)
      assert.equal(record?.lastFailure, undefined, '取消不是源的失败：不写 lastFailure')
      assert.equal(record?.failureCount ?? 0, 0, '不累计失败次数')
      assert.equal(record?.lastAttemptedAt, undefined, '也不盖尝试时间')
      assert.equal(record?.lastFetchedAt, undefined, '没有拿到内容')
    }
    assert.equal(lc.lastRefreshCompletedAt(), undefined, '被取消的轮次不写完成时间（不制造节流）')
    release?.()
  })
})

test('票04：并入者中止只停自己的等待 —— 共享轮照常跑完并落库', async () => {
  let release
  const gate = { promise: new Promise((resolve) => { release = resolve }), release: () => release?.() }
  await withRealLifecycle({ feedsPerRound: 3, gate }, async ({ hits, lc, feedIds }) => {
    const owner = lc.refreshNow()
    const deadline = Date.now() + 5000
    while (hits.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(hits.length, 3, '前置条件：共享轮已发出三个请求')

    const joiner = new AbortController()
    const joinPending = lc.refreshNow({ signal: joiner.signal })
    await new Promise((resolve) => setImmediate(resolve))
    joiner.abort()
    // 中止必须**当场**停等：给一个有界的判据（若实现退回「等共享轮结束」，这里超时判失败，
    // 而不是永远挂在 await 上）。
    let timer
    const raced = await Promise.race([
      joinPending,
      new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), 1000) }),
    ])
    clearTimeout(timer)
    assert.notEqual(raced, 'timeout', '并入者中止后必须立即退出等待，不得等共享轮结束')
    const joined = raced
    assert.equal(joined.outcome, 'in-flight', '并入者中止后仍以 in-flight 收尾')
    assert.equal(joined.attempted, 0, '并入者没有发起新抓取')
    assert.equal(lc.ready().feed(feedIds[0])?.lastFetchedAt, undefined, '共享轮此刻还没落库')

    release()
    const run = await owner
    assert.equal(run.outcome, 'ran', '共享轮照常跑完')
    for (const id of feedIds) {
      assert.equal(typeof lc.ready().feed(id)?.lastFetchedAt, 'string', '并入者退出不影响共享轮落库')
    }
    assert.equal(hits.length, 3, '没有因并入者退出而重发请求')
  })
})

test('FR-02 竞态兜底：目标 id 已不在订阅里 ⇒ ran attempted 0，不发请求也不抛错', async () => {
  await withRealLifecycle({ feedsPerRound: 3 }, async ({ hits, lc }) => {
    // 端点预检会先把未知 id 拦成 not-found（02 票）；这里钉的是「请求前被退订」的竞态：
    // 不抛错、不发请求，也不许退回轮转去抓别的源。
    const missing = await lc.refreshNow({ feedId: 'https://gone.example/feed.xml' })
    assert.deepEqual(missing, { outcome: 'ran', attempted: 0, total: 3 })
    assert.deepEqual(hits, [], '找不到目标 ⇒ 一个请求都不许发')
  })
})

test('票05：正在中止的在途轮不被新请求「并入消化」—— 新请求会新起一轮', async () => {
  let release
  const gate = { promise: new Promise((resolve) => { release = resolve }), release: () => release?.() }
  await withRealLifecycle({ feedsPerRound: 3, gate }, async ({ hits, lc }) => {
    const owner = new AbortController()
    const first = lc.refreshNow({ signal: owner.signal })
    const deadline = Date.now() + 5000
    while (hits.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(hits.length, 3, '前置条件：第一轮已发出三个请求')
    // 面板点「刷新」的形状：归属者的请求刚被顶掉/断开，新请求立刻到达。
    owner.abort()
    const next = lc.refreshNow()
    const started = Date.now() + 800
    while (hits.length < 6 && Date.now() < started) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(hits.length, 6,
      '在途轮正在中止时，新请求必须等它收尾后新起一轮；回 in-flight 等于把这次请求吞掉')
    release()
    const run = await next
    assert.equal(run.outcome, 'ran', '新请求以自己的轮次收尾')
    assert.equal(run.attempted, 3, '新轮抓了三个源')
    await first
  })
})

test('票05：卸载中止在途轮时，并入请求等完之后不再新起一轮（回 not-ready）', async () => {
  let release
  const gate = { promise: new Promise((resolve) => { release = resolve }), release: () => release?.() }
  await withRealLifecycle({ feedsPerRound: 3, gate }, async ({ hits, lc }) => {
    const first = lc.refreshNow()
    const deadline = Date.now() + 5000
    while (hits.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(hits.length, 3, '前置条件：在途轮已发出三个请求')
    const joiner = lc.refreshNow()
    await new Promise((resolve) => setImmediate(resolve))
    const stopping = lc.stop()
    const joined = await joiner
    assert.equal(joined.outcome, 'not-ready', '这一代已经卸载：并入请求不许在它关闭后再新起一轮')
    assert.equal(joined.attempted, 0)
    assert.equal(hits.length, 3, '不许为这次并入请求发起新的抓取')
    await stopping
    await first
  })
})
