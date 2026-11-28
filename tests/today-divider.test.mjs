/**
 * FR-01「今天到此为止」分界线：位置判据的纯函数测试。
 *
 * 判据全部落在 `todayDividerIndexOf` 上 —— 它只认排序键（`recency = publishedAt ?? fetchedAt`）
 * 与一个外部给的日界，不读时钟、不碰 DOM。DOM 层（文案、位置、档位门、键盘不受影响）在
 * tests/scroll-dom.test.mjs。
 *
 * 边界值刻意用「今天 00:00 那一刻」本身：半开区间与 `>=` 的差别只在这一个点上表达得出来。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { todayDividerIndexOf } from '../lib/today-divider.js'
import { startOfLocalDay } from '../lib/display-window.js'

const TODAY_FROM = '2026-11-28T00:00:00.000Z'

/** 一条最小形状的条目：只需要判据读的两个字段。 */
const at = (publishedAt, id) => ({ id, publishedAt, fetchedAt: '2026-11-01T00:00:00.000Z' })

test('FR-01 分界线：今天 3 条 + 更早 2 条 ⇒ 插在第 4 行之前（index=3）', () => {
  const items = [
    at('2026-11-28T12:00:00.000Z', 'a'),
    at('2026-11-28T09:00:00.000Z', 'b'),
    at('2026-11-28T00:00:00.000Z', 'c'),
    at('2026-11-27T23:59:59.000Z', 'd'),
    at('2026-11-20T00:00:00.000Z', 'e'),
  ]
  assert.equal(todayDividerIndexOf(items, TODAY_FROM), 3)
})

test('FR-01 分界线：日界那一刻算「今天」（>= 而不是 >）', () => {
  assert.equal(todayDividerIndexOf([at(TODAY_FROM, 'a'), at('2026-11-27T23:59:59.999Z', 'b')], TODAY_FROM), 1)
})

test('FR-01 分界线：全是今天 ⇒ 不画（下面没有更早的行）', () => {
  const items = [at('2026-11-28T12:00:00.000Z', 'a'), at('2026-11-28T08:00:00.000Z', 'b')]
  assert.equal(todayDividerIndexOf(items, TODAY_FROM), undefined)
})

test('FR-01 分界线：今天一条都没有 ⇒ 不画（画在首位等于说「今天空着」）', () => {
  const items = [at('2026-11-27T12:00:00.000Z', 'a'), at('2026-11-26T12:00:00.000Z', 'b')]
  assert.equal(todayDividerIndexOf(items, TODAY_FROM), undefined)
})

test('FR-01 分界线：空列表 ⇒ 不画且不抛', () => {
  assert.equal(todayDividerIndexOf([], TODAY_FROM), undefined)
})

test('FR-01 分界线：无 publishedAt 的条目按 fetchedAt 判 —— 今天抓到的算今天，不断线', () => {
  const items = [
    // 今天抓到的老文章：没有 publishedAt，recency 退到 fetchedAt（今天的时刻）⇒ 属于今天那一段。
    { id: 'a', fetchedAt: '2026-11-28T01:00:00.000Z' },
    at('2026-11-28T00:30:00.000Z', 'b'),
    at('2026-11-27T10:00:00.000Z', 'c'),
  ]
  assert.equal(todayDividerIndexOf(items, TODAY_FROM), 2, '无日期但今天抓到的排在前，分界线要落在它之后')
})

test('FR-01 分界线：无 publishedAt 且昨天抓到的 ⇒ 算更早', () => {
  const items = [at('2026-11-28T05:00:00.000Z', 'a'), { id: 'b', fetchedAt: '2026-11-27T05:00:00.000Z' }]
  assert.equal(todayDividerIndexOf(items, TODAY_FROM), 1)
})

test('FR-01 分界线：日界由 display-window 裁决者给（不在本模块重算 00:00）', () => {
  // 用真实裁决者的输出走一遍：本地自然日的 00:00，与手写字符串比较同义。
  const now = new Date('2026-11-28T13:00:00.000Z')
  const todayFrom = startOfLocalDay(now).toISOString()
  const items = [at(todayFrom, 'a'), at('2020-01-01T00:00:00.000Z', 'b')]
  assert.equal(todayDividerIndexOf(items, todayFrom), 1, '起点那一刻属于今天，所以分界线在第 2 行之前')
})
