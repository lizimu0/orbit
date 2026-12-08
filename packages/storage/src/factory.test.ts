import { describe, expect, it } from 'vitest';
import { createStorage } from './factory.js';
import { LocalFileStorage } from './local.js';
import { InMemoryStorage } from './memory.js';
import { S3Storage } from './s3.js';

/**
 * 生产环境的驱动选择（多副本部署）。
 *
 * `local` 驱动只在「所有 api / worker 实例挂同一个持久卷」时正确；
 * 多机部署下 API 写入的文件 worker 读不到，文档永远 FAILED，且健康检查全绿。
 * 所以生产环境：缺省 s3、禁止 memory、local 必须显式声明共享卷。
 */
describe('createStorage 生产环境规则', () => {
  const s3 = {
    endpoint: 'https://s3.us-east-1.amazonaws.com',
    region: 'us-east-1',
    bucket: 'orbit-prod',
    accessKeyId: 'AKIAEXAMPLE',
    secretAccessKey: 'real-secret',
  };

  it('未设置 STORAGE_DRIVER → 生产缺省 s3', () => {
    expect(createStorage({ isProduction: true, localDir: '/tmp', s3 })).toBeInstanceOf(S3Storage);
    // 空串 / 纯空白等价于未设置（compose 的 `${STORAGE_DRIVER:-}`）
    expect(createStorage({ driver: '', isProduction: true, localDir: '/tmp', s3 })).toBeInstanceOf(
      S3Storage,
    );
    expect(
      createStorage({ driver: '  ', isProduction: true, localDir: '/tmp', s3 }),
    ).toBeInstanceOf(S3Storage);
  });

  it('生产缺省 s3 但缺 S3 配置 → 构造时抛错，而不是回退到本地盘', () => {
    expect(() => createStorage({ isProduction: true, localDir: '/tmp' })).toThrow(/缺少 S3 配置/);
    expect(() =>
      createStorage({ isProduction: true, localDir: '/tmp', s3: { ...s3, bucket: '' } }),
    ).toThrow(/bucket/);
  });

  it('开发环境缺省仍是 local（行为不变）', () => {
    expect(createStorage({ localDir: '/tmp' })).toBeInstanceOf(LocalFileStorage);
    expect(createStorage({ driver: '', localDir: '/tmp' })).toBeInstanceOf(LocalFileStorage);
  });

  it('生产 local 未声明共享卷 → 拒绝，并指向 s3 / STORAGE_LOCAL_SHARED', () => {
    expect(() => createStorage({ driver: 'local', isProduction: true, localDir: '/tmp' })).toThrow(
      /STORAGE_LOCAL_SHARED=true/,
    );
    expect(() =>
      createStorage({ driver: 'local', isProduction: true, localShared: false, localDir: '/tmp' }),
    ).toThrow(/STORAGE_DRIVER=s3/);
  });

  it('生产 local + 显式共享卷声明 → 允许（单机 compose）', () => {
    expect(
      createStorage({ driver: 'local', isProduction: true, localShared: true, localDir: '/tmp' }),
    ).toBeInstanceOf(LocalFileStorage);
  });

  it('生产禁止 memory（api 与 worker 不共享进程内存）', () => {
    expect(() => createStorage({ driver: 'memory', isProduction: true, localDir: '/tmp' })).toThrow(
      /禁止 STORAGE_DRIVER=memory/,
    );
  });

  it('isTest 仍然优先（测试进程即使带着 production 标记也不碰 S3）', () => {
    expect(
      createStorage({ driver: 'memory', isTest: true, isProduction: true, localDir: '/tmp' }),
    ).toBeInstanceOf(InMemoryStorage);
  });

  it('生产拒绝开发默认密钥（含前后空白，等同于没注入 S3_*）', () => {
    expect(() =>
      createStorage({
        driver: 's3',
        isProduction: true,
        localDir: '/tmp',
        s3: { ...s3, accessKeyId: 'orbit', secretAccessKey: 'orbit_dev_password' },
      }),
    ).toThrow(/开发默认值/);
    expect(() =>
      createStorage({
        driver: 's3',
        isProduction: true,
        localDir: '/tmp',
        s3: { ...s3, accessKeyId: 'orbit', secretAccessKey: ' orbit_dev_password ' },
      }),
    ).toThrow(/开发默认值/);
    // 开发环境照常可用（本地 MinIO）
    expect(
      createStorage({
        driver: 's3',
        localDir: '/tmp',
        s3: { ...s3, accessKeyId: 'orbit', secretAccessKey: 'orbit_dev_password' },
      }),
    ).toBeInstanceOf(S3Storage);
  });

  it('生产拒绝 .env.production.example 的 CHANGE_ME 占位值', () => {
    for (const field of ['accessKeyId', 'secretAccessKey'] as const) {
      expect(
        () =>
          createStorage({
            isProduction: true,
            localDir: '/tmp',
            s3: { ...s3, [field]: 'CHANGE_ME' },
          }),
        field,
      ).toThrow(/示例占位值/);
    }
  });

  it('未知驱动名在生产同样报错（错误信息说明两种缺省）', () => {
    expect(() => createStorage({ driver: 'S3', isProduction: true, localDir: '/tmp', s3 })).toThrow(
      /生产环境等价于 s3/,
    );
  });
});
