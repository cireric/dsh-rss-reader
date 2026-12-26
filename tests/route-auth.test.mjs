/**
 * 宿主准入契约（2026-12-26 DSH 0.3.0 升级事故回归）。
 *
 * 现象：打开阅读器面板显示「HTTP 400」。
 * 根因：0.3.0 的 HostConnectionHandle 移除了请求级拒绝 API（`requestRejection`），
 * 改为 WebServer 按路由 `auth` 策略在调用 handler 之前统一准入；插件 handler 首行调用
 * `ctx.connection.requestRejection(req)` 抛 TypeError，被 WebServer 最外层兜底成 400，
 * 插件自己的 200 信封根本没写出。
 * 契约：路由注册声明 `auth: 'required'`（准入交给宿主），handler 不依赖 connection
 * 的任何方法；0.3.0 形状的 ctx（没有 connection）也能完成一次请求并拿到正常信封。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, inject } from '../lib/index.js'

test('0.3.0 升级回归：路由声明 auth 由 WebServer 准入，handler 不依赖 connection', async () => {
  assert.equal(inject.includes('connection'), false, '0.3.0 已移除 connection.requestRejection，inject 不得再依赖 connection')
  assert.equal(inject.includes('webServer'), true, '路由注册仍硬依赖 webServer')
  const savedHome = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'rss-route-auth-'))
  process.env.DSH_HOME = home
  let route
  let server
  const disposers = []
  try {
    const ctx = {
      logger: { info: () => {}, warn: () => {} },
      effect: (callback) => { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
      webServer: { register: (entry) => { route = entry; return () => { route = undefined } } },
      tools: { register: () => () => {} },
      on: () => () => {},
    }
    apply(ctx, { feeds: [], refreshOnStart: false })

    assert.equal(route.kind, 'prefix')
    assert.equal(route.path, '/rss-reader-api')
    assert.equal(route.auth, 'required', '准入必须交给 WebServer：未声明 auth 时默认值也是 required，这里显式钉住')

    server = createServer((req, res) => {
      // 镜像 WebServer listener 的兜底（packages/host/webserver/src/index.ts:661-668）：
      // handler 在写回信封前抛错会被宿主应答 400，避免变成 unhandled rejection 或挂满超时。
      Promise.resolve(route.handler(req, res)).catch(() => {
        if (!res.headersSent) { res.writeHead(400); res.end() }
      })
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const url = 'http://127.0.0.1:' + server.address().port + '/rss-reader-api'
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'overview', payload: {} }),
      signal: AbortSignal.timeout(3000),
    })
    assert.equal(response.status, 200, 'handler 不得在写回信封前抛错（0.3.0 下旧写法会抛 TypeError，被兜底成 400）')
    const body = await response.json()
    assert.equal(body.ok, true, '0.3.0 宿主下必须拿到正常信封：' + JSON.stringify(body).slice(0, 200))
  } finally {
    if (server !== undefined) await new Promise((resolve) => server.close(resolve))
    for (const dispose of disposers) { await dispose() }
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    rmSync(home, { recursive: true, force: true })
  }
})
