import { describe, expect, it } from 'vitest';
import { loadEnv, PRODUCTION_S3_REQUIRED_VARS, storageOptionsFromEnv } from './env.js';

const base = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
};

const s3Vars = {
  S3_ENDPOINT: 'https://s3.us-east-1.amazonaws.com',
  S3_BUCKET: 'orbit-prod',
  S3_ACCESS_KEY_ID: 'AKIAEXAMPLE',
  S3_SECRET_ACCESS_KEY: 'real-secret',
};

/**
 * 生产环境的对象存储配置必须在**解析环境变量时**失败。
 *
 * S3_* 有指向本地 MinIO 的默认值。如果只看解析后的值，
 * 「生产选了 s3 却没注入任何 S3_*」会被默认值掩盖：进程起得来，
 * 直到第一次上传才连不上 localhost:9000。
 */
describe('loadEnv 生产环境存储检查', () => {
  it('生产 + 未设置驱动（缺省 s3）+ 未注入 S3_* → 启动失败并列出缺项', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production' })).toThrow(
      new RegExp(PRODUCTION_S3_REQUIRED_VARS.join(', ')),
    );
  });

  it('错误信息给出单机共享卷的替代方案', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', STORAGE_DRIVER: 's3' })).toThrow(
      /STORAGE_LOCAL_SHARED=true/,
    );
  });

  it('只缺一项也会被点名', () => {
    const { S3_SECRET_ACCESS_KEY: _omit, ...partial } = s3Vars;
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', ...partial })).toThrow(
      /缺少：S3_SECRET_ACCESS_KEY$/m,
    );
  });

  it('空串或纯空白（compose 用 :- 语法透传未设置的变量）视同未设置', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', ...s3Vars, S3_ENDPOINT: '' })).toThrow(
      /缺少：S3_ENDPOINT/,
    );
    const whitespace = { ...base, NODE_ENV: 'production', ...s3Vars, S3_ENDPOINT: '   ' };
    expect(() => loadEnv(whitespace)).toThrow(/缺少：S3_ENDPOINT/);
    const dev = loadEnv({
      ...base,
      NODE_ENV: 'development',
      STORAGE_DRIVER: '  ',
      STORAGE_LOCAL_SHARED: '  ',
      S3_ENDPOINT: '  ',
    });
    expect(dev.STORAGE_DRIVER).toBeUndefined();
    expect(dev.STORAGE_LOCAL_SHARED).toBe(false);
    expect(dev.S3_ENDPOINT).toBe('http://localhost:9000');
  });

  it('生产 + S3_* 齐全 → 通过', () => {
    const env = loadEnv({ ...base, NODE_ENV: 'production', ...s3Vars });
    expect(env.S3_BUCKET).toBe('orbit-prod');
    expect(env.STORAGE_DRIVER).toBeUndefined();
  });

  it('生产 + local → 这里不要求 S3_*（共享卷声明由 createStorage 检查）', () => {
    const env = loadEnv({
      ...base,
      NODE_ENV: 'production',
      STORAGE_DRIVER: 'local',
      STORAGE_LOCAL_SHARED: 'true',
    });
    expect(env.STORAGE_LOCAL_SHARED).toBe(true);
  });

  it('开发 / 测试环境不受影响：S3_* 走 MinIO 默认值，空串回落默认值', () => {
    const env = loadEnv({ ...base, NODE_ENV: 'development', S3_ENDPOINT: '', S3_BUCKET: '' });
    expect(env.S3_ENDPOINT).toBe('http://localhost:9000');
    expect(env.S3_BUCKET).toBe('orbit-dev');
    expect(env.STORAGE_LOCAL_SHARED).toBe(false);
  });
});

describe('storageOptionsFromEnv', () => {
  it('api 与 worker 共用的构造参数带上生产标记与共享卷声明', () => {
    const env = loadEnv({
      ...base,
      NODE_ENV: 'production',
      STORAGE_DRIVER: 'local',
      STORAGE_LOCAL_SHARED: '1',
    });
    const options = storageOptionsFromEnv(env);
    expect(options).toMatchObject({
      driver: 'local',
      isTest: false,
      isProduction: true,
      localShared: true,
    });
    expect(options.localDir.length).toBeGreaterThan(0);
  });

  it('测试环境 isTest=true（强制内存实现）', () => {
    const env = loadEnv({ ...base, NODE_ENV: 'test' });
    expect(storageOptionsFromEnv(env)).toMatchObject({ isTest: true, isProduction: false });
  });
});
