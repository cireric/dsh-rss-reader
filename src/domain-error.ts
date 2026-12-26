/**
 * 宿主侧**可预期领域失败**的共同基类。
 *
 * 为什么单独成零依赖模块而不是放在 `src/domain.ts` 或 `src/shared.ts`：
 *  - `src/domain.ts` 依赖运行时 `zod`，而 `folders.ts` / `tags.ts` / `backfill.ts` 不该因此沾上它；
 *  - `src/shared.ts` 在客户端 bundle 可达图内，宿主错误基类不该被打进浏览器产物。
 *
 * 分发核（`src/endpoints.ts:createDispatch`）只在 `catch` 里按 `instanceof DomainError` 拦截一次，
 * 转成带 code 的失败信封；其余异常（磁盘/库故障）仍照旧记录日志并兜成 `internal`。
 */
export type DomainErrorCode = 'bad-request' | 'conflict' | 'not-found'

export class DomainError extends Error {
  readonly code: DomainErrorCode

  constructor(code: DomainErrorCode, message: string) {
    super(message)
    this.name = new.target.name
    this.code = code
  }
}
