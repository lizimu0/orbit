/**
 * 应用级错误。
 *
 * 设计要点：
 * - 每个错误带稳定的机器可读 `code`，前端/i18n 依赖 code 而不是文案；
 * - `httpStatus` 决定 HTTP 状态码，`details` 放结构化补充信息（字段错误、冲突值等）；
 * - 全局 errorHandler 统一序列化成 `{ error: { code, message, details?, requestId } }`。
 */

export type AppErrorDetails = Record<string, unknown>;

export class AppError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly details?: AppErrorDetails;

  constructor(code: string, message: string, httpStatus = 500, details?: AppErrorDetails) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    Error.captureStackTrace?.(this, new.target);
  }
}

/** 400 —— 请求语义不合法（业务校验） */
export class BadRequestError extends AppError {
  constructor(message = '请求参数不合法', details?: AppErrorDetails) {
    super('BAD_REQUEST', message, 400, details);
  }
}

/** 400 —— 结构校验失败（通常由 zod 触发，此处用于手工构造） */
export class ValidationError extends AppError {
  constructor(message = '请求数据校验失败', details?: AppErrorDetails) {
    super('VALIDATION_ERROR', message, 400, details);
  }
}

/** 401 —— 未认证 / 令牌失效 */
export class UnauthorizedError extends AppError {
  constructor(message = '未认证或登录已失效', details?: AppErrorDetails) {
    super('UNAUTHORIZED', message, 401, details);
  }
}

/** 403 —— 已认证但权限不足 */
export class ForbiddenError extends AppError {
  constructor(message = '权限不足', details?: AppErrorDetails) {
    super('FORBIDDEN', message, 403, details);
  }
}

/** 404 —— 资源不存在（跨租户访问也返回 404，避免泄露存在性） */
export class NotFoundError extends AppError {
  constructor(message = '资源不存在', details?: AppErrorDetails) {
    super('NOT_FOUND', message, 404, details);
  }
}

/** 409 —— 唯一约束冲突等 */
export class ConflictError extends AppError {
  constructor(message = '资源冲突', details?: AppErrorDetails) {
    super('CONFLICT', message, 409, details);
  }
}

/** 429 —— 触发限流 */
export class TooManyRequestsError extends AppError {
  constructor(message = '请求过于频繁，请稍后再试', details?: AppErrorDetails) {
    super('TOO_MANY_REQUESTS', message, 429, details);
  }
}

/** 500 —— 内部错误（message 不对外暴露） */
export class InternalError extends AppError {
  constructor(message = '服务器内部错误', details?: AppErrorDetails) {
    super('INTERNAL_ERROR', message, 500, details);
  }
}

/** 503 —— 依赖不可用（DB / Redis / 上游） */
export class ServiceUnavailableError extends AppError {
  constructor(message = '服务暂时不可用', details?: AppErrorDetails) {
    super('SERVICE_UNAVAILABLE', message, 503, details);
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

/** Prisma 的「记录不存在」错误码，避免为了一处判断而引入 @prisma/client 的类型依赖 */
export function isPrismaNotFound(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { code?: unknown }).code === 'P2025'
  );
}
