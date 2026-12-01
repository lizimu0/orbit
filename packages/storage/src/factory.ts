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

export function createStorage(options: StorageDriverOptions): ObjectStorage {
  if (options.isTest || options.driver === 'memory') {
    return new InMemoryStorage();
  }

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
  const driver = options.driver?.trim();
  if (driver !== undefined && driver !== 'local' && driver !== 's3') {
    throw new Error(
      `未知的 STORAGE_DRIVER：${JSON.stringify(options.driver)}` +
        `（允许：${[...KNOWN_DRIVERS].join(' | ')}；留空等价于 local）`,
    );
  }

  if (driver === 's3') {
    if (!options.s3) {
      throw new Error('STORAGE_DRIVER=s3 但缺少 S3 配置（endpoint/bucket/凭据）');
    }
    assertValidS3Config(options.s3);
    return new S3Storage(options.s3);
  }

  return new LocalFileStorage(options.localDir);
}
