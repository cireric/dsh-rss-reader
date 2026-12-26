/**
 * 原子写盘协议契约测试（`src/storage/atomic.ts`）。
 *
 * 使用真实临时目录（local-substitutable）：钉住 `0o600` 权限、可选 `0o700` 创建父目录且不改已有目录权限、
 * 默认不自动创建缺失父目录、以及 `renameSync` 失败（EISDIR）时清理 `.tmp` 且原目标不动。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { atomicWriteFile } from '../lib/storage/atomic.js'

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('atomicWriteFile：首次写入与覆盖写入保持 0600 权限且不留临时文件', () => {
  const dir = tempDir('rss-atomic-')
  try {
    const target = join(dir, 'data.json')
    atomicWriteFile(target, 'first\n', { label: '写测试文件' })
    assert.equal(readFileSync(target, 'utf8'), 'first\n')
    assert.equal(statSync(target).mode & 0o777, 0o600, '首次写入必须为 0600')
    assert.deepEqual(readdirSync(dir), ['data.json'], '不得残留 .tmp 文件')

    // 覆盖写入：同样保持 0600 与最新内容。
    atomicWriteFile(target, 'second\n', { label: '写测试文件' })
    assert.equal(readFileSync(target, 'utf8'), 'second\n')
    assert.equal(statSync(target).mode & 0o777, 0o600, '覆盖写入必须保持 0600')
    assert.deepEqual(readdirSync(dir), ['data.json'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('atomicWriteFile：createParentDir=true 按 0700 建缺失目录且不改已有目录权限', () => {
  const dir = tempDir('rss-atomic-mkdir-')
  try {
    const nestedDir = join(dir, 'a', 'b')
    const target = join(nestedDir, 'out.md')
    atomicWriteFile(target, '# hi\n', { label: '写导出文件', createParentDir: true })
    assert.equal(readFileSync(target, 'utf8'), '# hi\n')
    assert.equal(statSync(nestedDir).mode & 0o777, 0o700, '新建父目录必须为 0700')
    assert.equal(statSync(target).mode & 0o777, 0o600)

    const existing = join(dir, 'existing')
    mkdirSync(existing, { mode: 0o755 })
    chmodSync(existing, 0o755)
    atomicWriteFile(join(existing, 'out.md'), 'ok\n', { label: '写导出文件', createParentDir: true })
    assert.equal(statSync(existing).mode & 0o777, 0o755, '已有目录权限不得被修改')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('atomicWriteFile：默认不自动创建父目录，失败消息包含 label 与路径', () => {
  const dir = tempDir('rss-atomic-nomkdir-')
  try {
    const missingParent = join(dir, 'missing')
    const target = join(missingParent, 'config.json')
    assert.throws(
      () => atomicWriteFile(target, '{}', { label: '写订阅文件' }),
      (error) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /写订阅文件/)
        assert.ok(error.message.includes(target))
        assert.ok(error.cause !== undefined, '须保留原始 cause')
        return true
      },
    )
    assert.deepEqual(readdirSync(dir), [], '不得顺手创建缺失父目录')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('atomicWriteFile：rename 失败（目标为目录，EISDIR）时清理临时文件且原目标不动', () => {
  const dir = tempDir('rss-atomic-eisdir-')
  try {
    const targetDir = join(dir, 'occupied')
    mkdirSync(targetDir)
    assert.throws(
      () => atomicWriteFile(targetDir, 'content\n', { label: '写测试文件' }),
      (error) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /写测试文件/)
        assert.ok(error.message.includes(targetDir))
        assert.match(error.message, /临时文件已清理/)
        assert.ok(error.cause !== undefined)
        return true
      },
    )
    assert.equal(statSync(targetDir).isDirectory(), true, '原目标目录不得被破坏')
    assert.deepEqual(readdirSync(dir), ['occupied'], '失败后不得残留任何 .tmp 文件')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
