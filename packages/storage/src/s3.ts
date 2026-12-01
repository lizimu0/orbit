import { createHash, createHmac } from 'node:crypto';
import {
  assertSafeKey,
  type ObjectStorage,
  type StorageObject,
  type StorageWriteOptions,
} from './index.js';

/**
 * S3 兼容对象存储实现（AWS S3 / MinIO / R2 / OSS 均可）。
 *
 * 为什么手写 SigV4 而不是引 @aws-sdk/client-s3：
 *   1. 只需要 PUT/GET/DELETE/HEAD 四个操作，SDK 是几 MB 的依赖；
 *   2. 本仓库的测试风格是「注入 fetchImpl」—— 手写实现可以脱离真实
 *      S3 验证签名与请求构造（见 s3.test.ts 的 canonical request 断言）；
 *   3. 签名逻辑 ~80 行，且 AWS 文档把算法写得很死，不存在"看不懂"的问题。
 *
 * ⚠️ 如果将来要支持分片上传 / 预签名 URL / lifecycle，
 *   应直接换 @aws-sdk —— 手写实现只覆盖当前接口的最小集。
 */

export interface S3StorageConfig {
  /** 如 https://s3.us-east-1.amazonaws.com 或 http://localhost:9000（MinIO） */
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /**
   * 路径风格 `endpoint/bucket/key` 还是虚拟主机风格 `bucket.endpoint/key`。
   * MinIO 与大多数 S3 兼容服务要求 true；AWS S3 两种都支持，默认 true 更通用。
   */
  forcePathStyle?: boolean;
  /** 测试注入；缺省用全局 fetch */
  fetchImpl?: typeof fetch;
  /** 测试注入；缺省用当前时间（签名时间戳因此可复现） */
  now?: () => Date;
}

const SERVICE = 's3';
const ALGORITHM = 'AWS4-HMAC-SHA256';

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function amzDates(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  // 2026-01-02T03:04:05.000Z → 20260102T030405Z
  const amzDate = `${iso.slice(0, 8)}T${iso.slice(9, 15)}Z`;
  return { amzDate, dateStamp: iso.slice(0, 8) };
}

function signingKey(secretAccessKey: string, dateStamp: string, region: string): Buffer {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, SERVICE);
  return hmac(kService, 'aws4_request');
}

/** key 里的每一段单独 encode（assertSafeKey 已限制字符集，这里只是规范化） */
function canonicalUri(bucket: string, key: string, forcePathStyle: boolean): string {
  const encodedKey = key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return forcePathStyle ? `/${bucket}/${encodedKey}` : `/${encodedKey}`;
}

/** 虚拟主机风格需要把 bucket 拼进 host */
function endpointUrl(config: S3StorageConfig): URL {
  const endpoint = new URL(config.endpoint);
  if (config.forcePathStyle === false) {
    endpoint.hostname = `${config.bucket}.${endpoint.hostname}`;
  }
  return endpoint;
}

function requestUrl(config: S3StorageConfig, key: string): string {
  const endpoint = endpointUrl(config);
  const encodedKey = key.split('/').map(encodeURIComponent).join('/');
  const path =
    config.forcePathStyle === false ? `/${encodedKey}` : `/${config.bucket}/${encodedKey}`;
  return `${endpoint.origin}${path}`;
}

/** S3 user metadata：键名规范化为小写 [a-z0-9-]，非法键丢弃（不阻断上传） */
function metaHeaders(metadata: Record<string, string> | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata ?? {})) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9-]/g, '-');
    if (normalized) headers[`x-amz-meta-${normalized}`] = value;
  }
  return headers;
}

/**
 * AWS Signature Version 4（header 认证）。
 *
 * 只签这几个头：host / x-amz-content-sha256 / x-amz-date /
 * content-type / x-amz-meta-*。其余头（如 fetch 自动加的）不进签名，
 * 由发送方自行保证不被中间设备改动 —— 对象存储场景这是标准做法。
 */
function signRequest(params: {
  method: string;
  config: S3StorageConfig;
  key: string;
  headers: Record<string, string>;
  payloadHash: string;
  now: Date;
}): Record<string, string> {
  const { method, config, key, headers, payloadHash, now } = params;
  const { amzDate, dateStamp } = amzDates(now);
  const forcePathStyle = config.forcePathStyle !== false;

  const allHeaders: Record<string, string> = {
    host: endpointUrl(config).host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    ...headers,
  };

  const signedEntries = Object.entries(allHeaders)
    .map(([name, value]) => [name.toLowerCase(), value.trim()] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  const canonicalHeaders = signedEntries.map(([name, value]) => `${name}:${value}\n`).join('');
  const signedHeaders = signedEntries.map(([name]) => name).join(';');

  const canonicalRequest = [
    method,
    canonicalUri(config.bucket, key, forcePathStyle),
    '', // 无 query string
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${config.region}/${SERVICE}/aws4_request`;
  const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = createHmac(
    'sha256',
    signingKey(config.secretAccessKey, dateStamp, config.region),
  )
    .update(stringToSign, 'utf8')
    .digest('hex');

  return {
    ...allHeaders,
    authorization: `${ALGORITHM} Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export class S3Storage implements ObjectStorage {
  private readonly config: S3StorageConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(config: S3StorageConfig) {
    this.config = config;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.now = config.now ?? (() => new Date());
  }

  private async send(
    method: string,
    key: string,
    options: { body?: Buffer; contentType?: string; metadata?: Record<string, string> } = {},
  ): Promise<Response> {
    assertSafeKey(key);
    const payloadHash = sha256Hex(options.body ?? Buffer.alloc(0));
    const headers = signRequest({
      method,
      config: this.config,
      key,
      payloadHash,
      now: this.now(),
      headers: {
        ...(options.contentType ? { 'content-type': options.contentType } : {}),
        ...metaHeaders(options.metadata),
      },
    });
    // host 头由 fetch 自己设置；重复设置会被拒绝或发两次
    const { host: _host, ...sendHeaders } = headers;

    return this.fetchImpl(requestUrl(this.config, key), {
      method,
      headers: sendHeaders,
      ...(options.body ? { body: new Uint8Array(options.body) } : {}),
    });
  }

  async put(key: string, body: Buffer, options: StorageWriteOptions): Promise<StorageObject> {
    const response = await this.send('PUT', key, {
      body,
      contentType: options.contentType,
      metadata: options.metadata,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`S3 PUT ${key} 失败：HTTP ${response.status} ${detail.slice(0, 200)}`);
    }
    return { key, sizeBytes: body.byteLength, contentType: options.contentType };
  }

  async get(key: string): Promise<Buffer | null> {
    const response = await this.send('GET', key);
    if (response.status === 404) return null;
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`S3 GET ${key} 失败：HTTP ${response.status} ${detail.slice(0, 200)}`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  async delete(key: string): Promise<void> {
    // S3 的 DELETE 对不存在的 key 也返回 204 —— 天然幂等
    const response = await this.send('DELETE', key);
    if (!response.ok && response.status !== 404) {
      const detail = await response.text().catch(() => '');
      throw new Error(`S3 DELETE ${key} 失败：HTTP ${response.status} ${detail.slice(0, 200)}`);
    }
  }

  async head(key: string): Promise<StorageObject | null> {
    const response = await this.send('HEAD', key);
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`S3 HEAD ${key} 失败：HTTP ${response.status}`);
    }
    const size = Number(response.headers.get('content-length') ?? '0');
    return {
      key,
      sizeBytes: Number.isFinite(size) ? size : 0,
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
    };
  }
}
