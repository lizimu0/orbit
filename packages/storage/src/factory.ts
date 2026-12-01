import type { ObjectStorage } from './index.js';
import { LocalFileStorage } from './local.js';
import { InMemoryStorage } from './memory.js';
import { S3Storage, type S3StorageConfig } from './s3.js';

/**
 * 存储驱动选择 —— api 与 worker **必须共用同一份选择逻辑**。
 *
 * ⚠️ 早期两边各自写 `NODE_ENV === 'test' || STORAGE_DRIVER === 'memory' ? … : …`，
 *   表达式一字不差但各自演化：worker 漏了 s3 分支时，
 *   表现为「API 写进 S3、worker 还在读本地目录」—— 文档永远解析失败，
 *   且两边日志都看起来正常。所以选择逻辑收到这里，两边只传环境值。
 */
export interface StorageDriverOptions {
  /** `STORAGE_DRIVER`：`memory` | `local` | `s3`；缺省 `local` */
  driver?: string;
  /** `NODE_ENV === 'test'` 时强制内存实现（重启即丢，测试不该碰磁盘/S3） */
  isTest?: boolean;
  /** `local` 驱动的根目录（由调用方用 resolveStorageDir() 解析） */
  localDir: string;
  /** `s3` 驱动配置；driver=s3 时必填 */
  s3?: S3StorageConfig;
}

export function createStorage(options: StorageDriverOptions): ObjectStorage {
  if (options.isTest || options.driver === 'memory') {
    return new InMemoryStorage();
  }
  if (options.driver === 's3') {
    if (!options.s3) {
      throw new Error('STORAGE_DRIVER=s3 但缺少 S3 配置（endpoint/bucket/凭据）');
    }
    return new S3Storage(options.s3);
  }
  return new LocalFileStorage(options.localDir);
}
