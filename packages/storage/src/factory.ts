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
  /** `STORAGE_DRIVER`：`memory` | `local` | `s3`；缺省开发环境 `local`、生产环境 `s3` */
  driver?: string;
  /** `NODE_ENV === 'test'` 时强制内存实现（重启即丢，测试不该碰磁盘/S3） */
  isTest?: boolean;
  /**
   * `NODE_ENV === 'production'`。生产环境的规则更严（见 `resolveDriver`）：
   *   - 缺省驱动是 `s3`，而不是 `local`
   *   - 禁止 `memory`
   *   - `local` 必须同时声明 `localShared`
   */
  isProduction?: boolean;
  /**
   * `STORAGE_LOCAL_SHARED`：生产环境使用 `local` 驱动时的**显式声明** ——
   * 「所有 api 与 worker 实例挂载的是同一个持久卷」。
   *
   * 单机 docker compose（同一个命名卷）可以满足；多机 / 多节点不行。
   */
  localShared?: boolean;
  /** `local` 驱动的根目录（由调用方用 resolveStorageDir() 解析） */
  localDir: string;
  /** `s3` 驱动配置；driver=s3 时必填 */
  s3?: S3StorageConfig;
}

/** 认可的驱动名。拼错必须报错，不能静默回退。 */
const KNOWN_DRIVERS = new Set(['memory', 'local', 's3']);

/**
 * 校验 S3 配置 —— **在构造时失败，而不是等首次上传**。
 *
 * ⚠️ 为什么必须前置（审查发现）：
 *   `S3Storage` 构造函数只保存配置，不做任何校验。于是三种配置错误
 *   都会「启动成功、运行到第一次上传才炸」：
 *
 *     1. `endpoint` 不是合法 URL
 *        → 首次 put 抛 `Invalid URL`，但此时 API 已对外服务、健康检查是绿的
 *     2. `bucket` 为空
 *        → 拼出 `http://host//key` 的畸形 URL，S3 返回 400/403
 *     3. `accessKeyId` / `secretAccessKey` 为空
 *        → 签出一个空凭据的请求，S3 返回 403 SignatureDoesNotMatch
 *
 *   这类"延迟暴露"最难排查：**部署看起来成功了**，用户上传时才报错，
 *   而错误信息（Invalid URL / 403）指向的是 S3 而不是"配置写错了"。
 *
 *   放进构造期校验后，配错的环境**根本起不来** —— 与 `env.ts`
 *   「启动即失败」的既有原则一致。
 */
function assertValidS3Config(config: S3StorageConfig): void {
  const missing: string[] = [];
  if (!config.endpoint?.trim()) missing.push('endpoint');
  if (!config.region?.trim()) missing.push('region');
  if (!config.bucket?.trim()) missing.push('bucket');
  if (!config.accessKeyId?.trim()) missing.push('accessKeyId');
  if (!config.secretAccessKey?.trim()) missing.push('secretAccessKey');
  if (missing.length > 0) {
    throw new Error(`S3 配置缺少必填项：${missing.join(', ')}`);
  }

  let parsed: URL;
  try {
    parsed = new URL(config.endpoint);
  } catch {
    throw new Error(`S3 endpoint 不是合法 URL：${JSON.stringify(config.endpoint)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`S3 endpoint 协议必须是 http/https：${parsed.protocol}`);
  }

  /**
   * bucket 名会直接拼进 path-style URL 与 SigV4 的 canonical URI，
   * 含 `/` 或空格会产生签名对不上的请求（且错误是 403，很难联想到 bucket 名）。
   */
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(config.bucket)) {
    throw new Error(
      `S3 bucket 名不合法：${JSON.stringify(config.bucket)}` +
        '（S3 规范要求小写字母/数字/点/连字符，3-63 字符，首尾为字母数字）',
    );
  }
}

/**
 * S3 凭据的「不能用于生产」值：env.ts 的开发默认值，以及 .env.production.example 的占位符。
 *
 * ⚠️ 为什么要拦：`S3_*` 在 env schema 里有指向本地 MinIO 的默认值
 *   （`orbit` / `orbit_dev_password`）。生产忘了注入 `S3_SECRET_ACCESS_KEY` 时，
 *   默认值会让 `assertValidS3Config` 的「非空」检查**通过** ——
 *   进程正常启动，到第一次上传才得到一个 403。
 */
const NON_PRODUCTION_SECRETS = new Set(['orbit_dev_password']);
function isPlaceholder(value: string): boolean {
  return /^change[_-]?me/i.test(value.trim());
}

function assertProductionS3Config(config: S3StorageConfig): void {
  if (NON_PRODUCTION_SECRETS.has(config.secretAccessKey.trim())) {
    throw new Error(
      '生产环境的 S3_SECRET_ACCESS_KEY 仍是开发默认值（通常意味着没有注入 S3_* 环境变量）',
    );
  }
  for (const [name, value] of [
    ['S3_ACCESS_KEY_ID', config.accessKeyId],
    ['S3_SECRET_ACCESS_KEY', config.secretAccessKey],
    ['S3_BUCKET', config.bucket],
  ] as const) {
    if (isPlaceholder(value)) {
      throw new Error(`生产环境的 ${name} 仍是示例占位值（${JSON.stringify(value)}）`);
    }
  }
}

/**
 * 解析最终驱动名。
 *
 * ── 为什么生产环境缺省是 s3（多副本部署） ──
 *
 *   `local` 驱动把对象写到**本进程所在机器**的磁盘。API 收到上传后写入，
 *   再由 worker 读出来解析 —— 两者不在同一台机器（或没挂同一个卷）时，
 *   worker 只会得到「对象存储中找不到文件」，文档永远 FAILED；
 *   多个 API 副本之间同理（A 写入、B 删除时找不到）。
 *
 *   早期生产缺省是 `local`：单机 compose 下碰巧能用（共享命名卷），
 *   一旦扩到多机就静默出错，且健康检查全绿。
 *   所以生产环境要求**显式**选择：
 *     - 不写 → s3（缺 S3 配置时启动即失败）
 *     - local → 必须同时声明 STORAGE_LOCAL_SHARED=true
 *     - memory → 拒绝（进程内存，api 与 worker 之间根本不共享）
 */
function resolveDriver(options: StorageDriverOptions): 'memory' | 'local' | 's3' {
  const raw = options.driver?.trim();
  const driver = raw === '' ? undefined : raw;

  /**
   * ⚠️ **未知驱动名必须报错，不能静默回退到本地**（审查发现）。
   *
   *   早期这里是 `if (driver === 's3') …; return new LocalFileStorage(…)`：
   *   `STORAGE_DRIVER=S3`（大写拼错）或 `STORAGE_DRIVER=s3 `（尾随空格）
   *   都会落到默认分支 → 生产环境**悄悄写到容器本地盘**。
   *
   *   后果极隐蔽：
   *     · 健康检查全绿、上传返回 202、日志没有任何异常
   *     · 文档解析「成功」，但对象只存在于当前容器的可写层
   *     · 容器重启 / 滚动更新后全部丢失 —— 而数据库里 READY 记录还在，
   *       用户点开文档就是 404
   *
   *   所以拼错必须让进程起不来：**宁可部署失败，也不要静默丢数据**。
   */
  if (driver !== undefined && !KNOWN_DRIVERS.has(driver)) {
    throw new Error(
      `未知的 STORAGE_DRIVER：${JSON.stringify(options.driver)}` +
        `（允许：${[...KNOWN_DRIVERS].join(' | ')}；` +
        `留空时开发环境等价于 local，生产环境等价于 s3）`,
    );
  }

  if (!options.isProduction) {
    return (driver as 'memory' | 'local' | 's3' | undefined) ?? 'local';
  }

  if (driver === undefined || driver === 's3') return 's3';
  if (driver === 'memory') {
    throw new Error(
      '生产环境禁止 STORAGE_DRIVER=memory：对象只存在于单个进程内存，' +
        'api 与 worker 之间不共享，重启即丢',
    );
  }
  if (!options.localShared) {
    throw new Error(
      '生产环境使用 STORAGE_DRIVER=local 时必须显式设置 STORAGE_LOCAL_SHARED=true，' +
        '声明所有 api 与 worker 实例挂载的是同一个持久卷（仅单机部署可满足）。' +
        '多机 / 多副本部署请改用 STORAGE_DRIVER=s3。',
    );
  }
  return 'local';
}

export function createStorage(options: StorageDriverOptions): ObjectStorage {
  if (options.isTest) {
    return new InMemoryStorage();
  }

  const driver = resolveDriver(options);
  if (driver === 'memory') {
    return new InMemoryStorage();
  }

  if (driver === 's3') {
    if (!options.s3) {
      throw new Error('STORAGE_DRIVER=s3 但缺少 S3 配置（endpoint/bucket/凭据）');
    }
    assertValidS3Config(options.s3);
    if (options.isProduction) assertProductionS3Config(options.s3);
    return new S3Storage(options.s3);
  }

  return new LocalFileStorage(options.localDir);
}
