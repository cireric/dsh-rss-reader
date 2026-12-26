/**
 * 浏览器 RPC 失败信封的 Error 投影（R7 05）。
 *
 * 为什么单独成文件（2026-11-26 评审修复）：`store.ts` 需要 `RpcError` 来构造 `browserRpc`
 * 的错误，`translate-actions.ts` 需要 `instanceof RpcError` 读 `details.reason`。类若继续住在
 * store 里，两个模块就形成运行时循环依赖；把这个叶子模块抽出来后依赖方向是单向的：
 * translate-actions → rpc-error ← store。
 *
 * `message` 仍逐字保持 `code: message`：既有调用点只依赖 `instanceof Error` 与这句文本，
 * 日志与错误提示不受影响；新的翻译编排用 `instanceof RpcError` 读 `code` / `details`。
 */
export class RpcError extends Error {
  readonly code: string
  readonly details: object
  /**
   * 信封里的 message 原文（不带 `code: ` 前缀）。
   *
   * `Error.message` 为了兼容既有日志仍是 `code: message`；但界面上要展示的是宿主给的
   * 那句话本身（FR-02 的 not-found 行内结果），再拼一个 `not-found:` 是客户端自造的噪音。
   */
  readonly rawMessage: string

  constructor(code: string, message: string, details: object) {
    super(code + ': ' + message)
    this.name = 'RpcError'
    this.code = code
    this.details = details
    this.rawMessage = message
  }
}

/**
 * 提取可展示的错误文本（保持既有的 `Error.message` / `String` 口径，含 `RpcError` 的 `code: ` 前缀）。
 *
 * 集中在一处收口 40 处散落模板：若日后统一去前缀，只需改这一处。
 */
export function errorMessageOf(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure)
}

/**
 * 提取给读者看的失败原文：`RpcError` 取不带 `code: ` 前缀的 `rawMessage`，其余回落 `errorMessageOf`。
 */
export function rpcMessageOf(failure: unknown): string {
  return failure instanceof RpcError ? failure.rawMessage : errorMessageOf(failure)
}
