import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  assertSafeKey,
  type ObjectStorage,
  type StorageObject,
  type StorageWriteOptions,
} from './index.js';

/**
 * 本地文件系统实现。
 *
 * 用于：本地开发、CI、端到端测试。
 *
 * 安全要点：所有 key 都先过 `assertSafeKey`，再用 `resolve` 确认最终路径
 * 仍在 baseDir 内。少这一步，一个 `../../` 的 key 就能写到任意位置。
 */
export class LocalFileStorage implements ObjectStorage {
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = resolve(baseDir);
  }

  private resolvePath(key: string): string {
    assertSafeKey(key);
    const full = resolve(join(this.baseDir, key));
    // 二次确认：即使 assertSafeKey 有漏洞，也不能逃出 baseDir
    if (
      full !== this.baseDir &&
      !full.startsWith(`${this.baseDir}${process.platform === 'win32' ? '\\' : '/'}`)
    ) {
      throw new Error(`对象 key 越界：${key}`);
    }
    return full;
  }

  async put(key: string, body: Buffer, options: StorageWriteOptions): Promise<StorageObject> {
    const full = this.resolvePath(key);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, body);
    // 元数据随对象存一份 sidecar，便于本地调试时查看来源
    if (options.metadata && Object.keys(options.metadata).length > 0) {
      await writeFile(`${full}.meta.json`, JSON.stringify(options.metadata, null, 2), 'utf8');
    }
    return { key, sizeBytes: body.byteLength, contentType: options.contentType };
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.resolvePath(key));
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    const full = this.resolvePath(key);
    await rm(full, { force: true });
    await rm(`${full}.meta.json`, { force: true });
  }

  async head(key: string): Promise<StorageObject | null> {
    try {
      const info = await stat(this.resolvePath(key));
      return { key, sizeBytes: info.size, contentType: guessContentType(key) };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT'
  );
}

function guessContentType(key: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(key)?.[1]?.toLowerCase();
  switch (ext) {
    case 'txt':
      return 'text/plain';
    case 'md':
    case 'markdown':
      return 'text/markdown';
    case 'html':
    case 'htm':
      return 'text/html';
    case 'csv':
      return 'text/csv';
    case 'json':
      return 'application/json';
    case 'pdf':
      return 'application/pdf';
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    default:
      return 'application/octet-stream';
  }
}
