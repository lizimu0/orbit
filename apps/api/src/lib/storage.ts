import { mkdir } from 'node:fs/promises';
import { resolveStorageDir, storageOptionsFromEnv } from '@orbit/config';
import { createStorage, LocalFileStorage, type ObjectStorage } from '@orbit/storage';

/**
 * 对象存储的进程级单例。
 *
 * 选择逻辑在 `@orbit/storage` 的 `createStorage`（api 与 worker 共用，
 * 防止两边驱动不一致导致「写进去读不到」）：
 *   - NODE_ENV=test 或 STORAGE_DRIVER=memory → 内存（测试用，重启即丢；生产禁止）
 *   - STORAGE_DRIVER=s3 → S3 兼容存储（AWS S3 / MinIO / R2，见 env.S3_*）；**生产缺省**
 *   - STORAGE_DRIVER=local → 本地文件系统（开发缺省；生产需 STORAGE_LOCAL_SHARED=true）
 */
let storage: ObjectStorage | null = null;

/** 单文件上限 50MB。与 @fastify/multipart 的 limits.fileSize 保持一致。 */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/**
 * ⚠️ **目录必须与 worker 解析成同一个。**
 *
 *   早期这里用 `join(process.cwd(), '.data', 'storage')`，
 *   而 worker 里写着一模一样的表达式 —— 两边都"看起来对"，实际算出来不同：
 *   `pnpm dev` 下 cwd 分别是 `apps/api` 与 `apps/worker`。
 *
 *   结果：上传 202 成功、worker 立刻报「对象存储中找不到文件」，文档永远 FAILED。
 *   所以改由 `@orbit/config` 用 `import.meta.url` 锚定到仓库根，
 *   不再依赖任何一个进程的 cwd。
 */
function storageBaseDir(): string {
  return resolveStorageDir();
}

function driverFor(): ObjectStorage {
  return createStorage(storageOptionsFromEnv());
}

export function getStorage(): ObjectStorage {
  storage ??= driverFor();
  return storage;
}

/** 测试注入用 */
export function __setStorageForTests(next: ObjectStorage | null): void {
  storage = next;
}

/**
 * 启动时构造存储驱动并做准备工作 —— **配置错误在启动时失败，而不是首次上传时**。
 *
 * ⚠️ 早期这个函数只在 local 驱动下 mkdir，而且**没有任何地方调用它**；
 *   `getStorage()` 是懒加载，于是 STORAGE_DRIVER 拼错、S3 配置非法这类
 *   factory 里写明「构造时失败」的错误，实际要等到第一次上传才抛 ——
 *   API 早已对外服务、健康检查全绿。现在由 main.ts 在 listen 之前调用。
 */
export async function ensureStorageReady(): Promise<ObjectStorage> {
  const instance = getStorage();
  if (instance instanceof LocalFileStorage) {
    await mkdir(storageBaseDir(), { recursive: true });
  }
  return instance;
}
