import { resetEnvCache } from '@orbit/config';
import { S3Storage } from '@orbit/storage';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { __setStorageForTests, ensureStorageReady, getStorage } from './storage.js';

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('DATABASE_URL', 'postgresql://localhost/test');
  vi.stubEnv('JWT_ACCESS_SECRET', 'a'.repeat(32));
  vi.stubEnv('JWT_REFRESH_SECRET', 'b'.repeat(32));
  vi.stubEnv('STORAGE_DRIVER', 's3');
  vi.stubEnv('S3_ENDPOINT', 'https://s3.example.test');
  vi.stubEnv('S3_BUCKET', 'orbit-test');
  vi.stubEnv('S3_ACCESS_KEY_ID', 'test-key-id');
  vi.stubEnv('S3_SECRET_ACCESS_KEY', 'test-secret');
  resetEnvCache();
});

afterEach(() => {
  __setStorageForTests(null);
  vi.unstubAllEnvs();
  resetEnvCache();
});

it('启动时选择配置的 S3 驱动', async () => {
  await ensureStorageReady();
  expect(getStorage()).toBeInstanceOf(S3Storage);
});

it('遗漏 S3 密钥时，启动检查指出具体字段', async () => {
  vi.stubEnv('S3_SECRET_ACCESS_KEY', undefined);
  await expect(ensureStorageReady()).rejects.toThrow('S3_SECRET_ACCESS_KEY');
});

it('生产环境拒绝 API 与 Worker 无法共享的进程内存储', async () => {
  vi.stubEnv('STORAGE_DRIVER', 'memory');
  await expect(ensureStorageReady()).rejects.toThrow('STORAGE_DRIVER');
});
