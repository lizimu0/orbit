import { mkdir } from 'node:fs/promises';
import { resolveStorageDir } from '@orbit/config';
import { InMemoryStorage, LocalFileStorage, type ObjectStorage } from '@orbit/storage';

/**
 * 对象存储的进程级单例。
 *
 * 选择逻辑：
 *   - NODE_ENV=test 或 STORAGE_DRIVER=memory → 内存（测试用，重启即丢）
 *   - 其余 → 本地文件系统（开发默认，目录见下）
 *
 * 生产应切到 S3 实现：只需新增一个实现类并在 driverFor() 里返回，业务代码零改动。
 * TODO(M2): STORAGE_DRIVER=s3 → S3Storage（需 @aws-sdk/client-s3）。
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
  if (process.env.NODE_ENV === 'test' || process.env.STORAGE_DRIVER === 'memory') {
    return new InMemoryStorage();
  }
  return new LocalFileStorage(storageBaseDir());
}

export function getStorage(): ObjectStorage {
  storage ??= driverFor();
  return storage;
}

/** 测试注入用 */
export function __setStorageForTests(next: ObjectStorage | null): void {
  storage = next;
}

/** 启动时确保本地存储目录存在（否则首次上传会因父目录缺失而失败） */
export async function ensureStorageReady(): Promise<void> {
  if (process.env.NODE_ENV === 'test' || process.env.STORAGE_DRIVER === 'memory') return;
  await mkdir(storageBaseDir(), { recursive: true });
}
