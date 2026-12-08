import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 多副本部署：对象存储配置在 compose / .env.production.example / docs / 代码 四处必须一致。
 *
 * ⚠️ 早期 docker-compose.prod.yml 只传 STORAGE_DIR，不传 STORAGE_DRIVER 与 S3_*：
 *   .env.production.example 里列着完整的 S3 配置，填了也**进不了容器**，
 *   进程按缺省 local 写本地卷。单机碰巧能用，多机时 worker 读不到 API 写入的文件。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

const S3_VARS = [
  'S3_ENDPOINT',
  'S3_REGION',
  'S3_BUCKET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'S3_FORCE_PATH_STYLE',
];

describe('多副本存储：compose 必须把驱动与 S3 配置传进容器', () => {
  const compose = read('docker-compose.prod.yml');

  it('STORAGE_DRIVER 缺省为 s3，STORAGE_LOCAL_SHARED 缺省为 false', () => {
    expect(compose).toMatch(/^ {2}STORAGE_DRIVER: \$\{STORAGE_DRIVER:-s3\}$/m);
    expect(compose).toMatch(/^ {2}STORAGE_LOCAL_SHARED: \$\{STORAGE_LOCAL_SHARED:-false\}$/m);
  });

  it.each(S3_VARS)('%s 进入 x-app-env（api 与 worker 共用）', (name) => {
    expect(compose).toMatch(new RegExp(`^ {2}${name}: \\$\\{${name}:-[^}]*\\}$`, 'm'));
  });

  it('api 与 worker 挂同一个 app-storage 卷（local 驱动的前提）', () => {
    const mounts = compose.match(/- app-storage:\/app\/\.data\/storage/g) ?? [];
    expect(mounts).toHaveLength(2);
  });
});

describe('多副本存储：.env.production.example 与 compose 一致', () => {
  const example = read('.env.production.example');

  it('显式写出 STORAGE_DRIVER=s3 与 STORAGE_LOCAL_SHARED=false', () => {
    expect(example).toMatch(/^STORAGE_DRIVER=s3$/m);
    expect(example).toMatch(/^STORAGE_LOCAL_SHARED=false$/m);
  });

  it.each(S3_VARS)('列出 %s', (name) => {
    expect(example).toMatch(new RegExp(`^${name}=`, 'm'));
  });
});

describe('多副本存储：启动即失败的接线', () => {
  it('api 在 buildServer 与 listen 之前构造存储驱动', () => {
    const main = read('apps/api/src/main.ts');
    const ready = main.indexOf('await ensureStorageReady()');
    const build = main.indexOf('await buildServer()');
    const listen = main.indexOf('await app.listen(');
    expect(ready).toBeGreaterThan(0);
    expect(ready).toBeLessThan(build);
    expect(build).toBeLessThan(listen);
  });

  it('worker 在连库自检与注册队列消费者之前构造存储驱动', () => {
    const main = read('apps/worker/src/main.ts');
    const ready = main.indexOf('getStorage().constructor.name');
    const dbCheck = main.indexOf('prisma.$queryRaw');
    const firstWorker = main.indexOf('new Worker<');
    expect(ready).toBeGreaterThan(0);
    expect(ready).toBeLessThan(dbCheck);
    expect(dbCheck).toBeLessThan(firstWorker);
  });

  it('api 与 worker 用同一份 storageOptionsFromEnv（不再各自拼参数）', () => {
    for (const file of [
      'apps/api/src/lib/storage.ts',
      'apps/worker/src/processors/document-ingest.ts',
    ]) {
      const src = read(file);
      expect(src, file).toContain('createStorage(storageOptionsFromEnv())');
      expect(src, file).not.toMatch(/driver:\s*process\.env\.STORAGE_DRIVER/);
    }
  });

  it('CI 部署 job 验证「缺 S3 配置时拒绝启动」', () => {
    const ci = read('.github/workflows/ci.yml');
    expect(ci).toContain('生产缺 S3 配置时启动即失败');
    expect(ci).toMatch(/STORAGE_LOCAL_SHARED: ["']true["']/);
  });
});

describe('多副本存储：部署文档', () => {
  const doc = read('docs/08-deployment.md');

  it('不再声称 worker「无需改动」即可跨机扩容', () => {
    expect(doc).not.toMatch(/无需改动（worker 无状态）/);
    expect(doc).toMatch(/### 5\.1 多副本与对象存储/);
  });

  it('写明生产默认 s3 与 local 的共享卷声明', () => {
    expect(doc).toMatch(/`s3`（\*\*生产默认\*\*）/);
    expect(doc).toContain('STORAGE_LOCAL_SHARED=true');
  });
});
