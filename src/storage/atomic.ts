/**
 * 原子写盘协议的唯一实现（`config.json` / `settings.json` / 导出 Markdown 共用）。
 *
 * 协议：同目录 `.uuid.tmp` → `openSync('wx', 0o600)` → `writeFileSync` → `fsyncSync` → `closeSync`
 * → `renameSync`；失败时清理临时文件并把原错误挂在 `cause` 上。
 *
 * 为什么抽成独立存储模块：三处此前各自内联了同一套 30 行协议，改权限、fsync 或清理逻辑时
 * 必须同步三处且没有任何断言能发现漏改。只暴露真正存在差异的两个选项（错误前缀与是否建父目录），
 * 不把文件格式校验混进来。
 */
import { randomUUID } from 'node:crypto'
import {
  closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

export interface AtomicWriteOptions {
  /** 失败错误消息前缀（如「写订阅文件」「写设置文件」「写导出文件」）。 */
  readonly label: string
  /** 是否按 0o700 递归创建缺失的父目录（不改已有目录权限）；默认 false。 */
  readonly createParentDir?: boolean
}

/**
 * 原子写 UTF-8 文本文件：临时文件与目标文件同目录、权限固定 `0o600`，避免半截写入与权限放宽。
 */
export function atomicWriteFile(path: string, content: string, options: AtomicWriteOptions): void {
  const dir = dirname(path)
  const tmp = join(dir, '.' + randomUUID() + '.tmp')
  try {
    if (options.createParentDir === true) {
      // 只在缺失时按 0700 创建；已存在的目录不改权限（不 chmod 用户既有目录）。
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    // 'wx' + 0600：临时文件也必须是 0600，否则 rename 之后权限就跟着放宽了。
    const fd = openSync(tmp, 'wx', 0o600)
    try {
      writeFileSync(fd, content, 'utf8')
      // fsync 才让「rename 之后的内容」在掉电后真的还在；只 rename 只保证「要么旧要么新」。
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, path)
  } catch (error) {
    // 失败不能留下垃圾临时文件：原文件保持不动，并把清理失败一并显式报告。
    try {
      rmSync(tmp, { force: true })
    } catch (cleanupError) {
      throw new Error(
        `${options.label} ${path} 失败：${String(error)}；清理临时文件 ${tmp} 也失败：${String(cleanupError)}`,
        { cause: error },
      )
    }
    throw new Error(`${options.label} ${path} 失败（临时文件已清理，原文件未动）：${String(error)}`, {
      cause: error,
    })
  }
}
