/**
 * 对象存储抽象。
 *
 * 为什么先做抽象而不是直接接 S3：
 *   1. 开发与 CI 不该依赖 MinIO 容器（会拖慢本地启动、增加环境门槛）；
 *   2. 本地文件系统实现足以覆盖「上传 → 解析 → 入库」的完整验证路径；
 *   3. 只需换一个实现类即可切到 S3/R2，业务代码零改动。
 *
 * 接口刻意保持最小：只做 put/get/delete/head。
 * 不提供 list / 批量操作 —— 需要时可加，但不要因为「可能有用」就预先设计。
 */

export interface StorageObject {
  key: string;
  sizeBytes: number;
  contentType: string;
}

export interface StorageWriteOptions {
  contentType: string;
  /** 元数据会随对象一起存取（S3 的 object metadata） */
  metadata?: Record<string, string>;
}

export interface ObjectStorage {
  /** 上传；返回最终 key（可能被规范化） */
  put(key: string, body: Buffer, options: StorageWriteOptions): Promise<StorageObject>;
  /** 读取；不存在时返回 null（不抛错，避免调用方要包 try/catch） */
  get(key: string): Promise<Buffer | null>;
  /** 删除；不存在视为成功（幂等） */
  delete(key: string): Promise<void>;
  /** 存在性与大小；不存在返回 null */
  head(key: string): Promise<StorageObject | null>;
  /** 生成对象的访问地址（本地实现返回 file:// 或 null，S3 返回签名 URL） */
  publicUrl?(key: string): Promise<string | null>;
}

/**
 * 对象 key 的规范：
 *   tenants/{tenantId}/kb/{kbId}/{docId}/original.{ext}
 *
 * 为什么把 tenantId 放在最前面：
 *   1. S3 按前缀分区，租户数据物理上聚在一起，便于按租户导出/删除（GDPR）；
 *   2. 排查时一眼能看出归属；
 *   3. 将来要按租户迁移到独立 bucket 时，前缀即边界。
 */
export function buildObjectKey(params: {
  tenantId: string;
  knowledgeBaseId: string;
  documentId: string;
  extension: string;
}): string {
  const ext = params.extension.replace(/^\./, '').toLowerCase() || 'bin';
  return `tenants/${params.tenantId}/kb/${params.knowledgeBaseId}/${params.documentId}/original.${ext}`;
}

/**
 * 从文件名/mime 推断扩展名。
 *
 * 注意：**不要**信任用户提供的文件名里的扩展名（可能是 `../../etc/passwd` 或 `x.php`）。
 * 这里只接受白名单内的扩展，其余一律落到 `bin`。
 */
const SAFE_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'html',
  'htm',
  'csv',
  'json',
  'pdf',
  'docx',
  'doc',
]);

export function safeExtension(fileName: string, mimeType?: string): string {
  const fromName = /\.([a-z0-9]+)$/i.exec(fileName)?.[1]?.toLowerCase();
  if (fromName && SAFE_EXTENSIONS.has(fromName)) return fromName;

  const fromMime = mimeType?.split('/')[1]?.split(';')[0]?.toLowerCase();
  if (fromMime && SAFE_EXTENSIONS.has(fromMime)) return fromMime;

  // mime 里常见别名
  if (mimeType === 'text/markdown') return 'md';
  if (mimeType === 'application/pdf') return 'pdf';

  return 'bin';
}

/** 防御路径穿越：key 里不允许出现 .. 或绝对路径 */
export function assertSafeKey(key: string): void {
  if (!key || key.length > 512) {
    throw new Error(`对象 key 非法：长度异常（${key?.length ?? 0}）`);
  }
  if (key.includes('..') || key.startsWith('/') || key.includes('\\')) {
    throw new Error(`对象 key 非法：含路径穿越片段 ${JSON.stringify(key)}`);
  }
  if (!/^[A-Za-z0-9._\-/]+$/.test(key)) {
    throw new Error(`对象 key 含非法字符：${JSON.stringify(key)}`);
  }
}
