/**
 * 内存实现。
 *
 * 用途：单元测试与端到端验证脚本。**不要**用于生产——重启即丢。
 * 相比 mock 的好处：行为与真实实现一致（get 返回 null 而非抛错、delete 幂等）。
 */
import {
  assertSafeKey,
  type ObjectStorage,
  type StorageObject,
  type StorageWriteOptions,
} from './index.js';

interface Entry {
  body: Buffer;
  contentType: string;
  metadata: Record<string, string>;
}

export class InMemoryStorage implements ObjectStorage {
  private readonly objects = new Map<string, Entry>();

  async put(key: string, body: Buffer, options: StorageWriteOptions): Promise<StorageObject> {
    assertSafeKey(key);
    this.objects.set(key, {
      body: Buffer.from(body),
      contentType: options.contentType,
      metadata: options.metadata ?? {},
    });
    return { key, sizeBytes: body.byteLength, contentType: options.contentType };
  }

  async get(key: string): Promise<Buffer | null> {
    assertSafeKey(key);
    return this.objects.get(key)?.body ?? null;
  }

  async delete(key: string): Promise<void> {
    assertSafeKey(key);
    this.objects.delete(key);
  }

  async head(key: string): Promise<StorageObject | null> {
    assertSafeKey(key);
    const entry = this.objects.get(key);
    if (!entry) return null;
    return { key, sizeBytes: entry.body.byteLength, contentType: entry.contentType };
  }

  /** 测试辅助：列出所有 key（真实实现不提供，避免诱导做全表扫描） */
  listKeys(): string[] {
    return [...this.objects.keys()].sort();
  }
}
