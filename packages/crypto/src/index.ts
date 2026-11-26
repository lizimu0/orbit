/**
 * 信封加密（AES-256-GCM）。
 *
 * 用途：租户自带（BYO）的供应商 API Key、Webhook 签名密钥等。
 * 这些密文会进数据库，所以必须满足：
 *   1. 加密后带随机 IV（同一明文每次密文不同）；
 *   2. 带 AAD 绑定到租户 + 用途，防止把 A 租户的密文挪到 B 租户行里解密；
 *   3. 版本化（v1: 前缀），便于将来轮换算法或主密钥。
 *
 * 主密钥来自 MASTER_ENCRYPTION_KEY（32 字节 base64），只在进程内存里存在。
 * 生产环境建议换成 KMS / Vault 提供的主密钥，本模块留了 `KeyProvider` 抽象。
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12; // GCM 推荐 96 bit
const TAG_BYTES = 16;
const VERSION = 'v1';

export class EncryptionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'EncryptionError';
  }
}

/** 主密钥提供者。默认从环境变量读取；生产可替换为 KMS 实现。 */
export interface KeyProvider {
  getMasterKey(): Buffer;
}

export class EnvKeyProvider implements KeyProvider {
  private readonly key: Buffer;

  constructor(base64Key?: string) {
    const raw = base64Key ?? process.env.MASTER_ENCRYPTION_KEY;
    if (!raw) {
      throw new EncryptionError(
        "MASTER_ENCRYPTION_KEY 未设置。生成方式：node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\"",
      );
    }
    const key = Buffer.from(raw, 'base64');
    if (key.length !== 32) {
      throw new EncryptionError(`MASTER_ENCRYPTION_KEY 必须是 32 字节，实际 ${key.length} 字节`);
    }
    this.key = key;
  }

  getMasterKey(): Buffer {
    return this.key;
  }
}

/**
 * AAD：把密文绑定到具体上下文。
 * 同一份密钥被复制到另一行、另一个租户时，解密会失败——这是我们想要的。
 */
export interface CipherContext {
  tenantId: string;
  /** 用途标签，如 'provider-credential' / 'webhook-secret' */
  purpose: string;
}

function buildAad(ctx: CipherContext): Buffer {
  return Buffer.from(`${VERSION}:${ctx.tenantId}:${ctx.purpose}`, 'utf8');
}

/**
 * 加密。返回 `v1.<iv>.<tag>.<ciphertext>`（各段 base64url）。
 */
export function encryptSecret(
  plaintext: string,
  ctx: CipherContext,
  provider?: KeyProvider,
): string {
  const keyProvider = provider ?? new EnvKeyProvider();
  const key = keyProvider.getMasterKey();
  const iv = randomBytes(IV_BYTES);

  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(buildAad(ctx));

  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [
    VERSION,
    iv.toString('base64url'),
    tag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

/**
 * 解密。上下文不匹配、密文被篡改、主密钥错误都会抛 EncryptionError。
 */
export function decryptSecret(
  cipherText: string,
  ctx: CipherContext,
  provider?: KeyProvider,
): string {
  const parts = cipherText.split('.');
  if (parts.length !== 4) {
    throw new EncryptionError('密文格式非法：期望 4 段');
  }
  const [version, ivPart, tagPart, dataPart] = parts;
  if (version !== VERSION) {
    throw new EncryptionError(`不支持的密文版本：${String(version)}`);
  }
  if (!ivPart || !tagPart || !dataPart) {
    throw new EncryptionError('密文格式非法：存在空段');
  }

  const keyProvider = provider ?? new EnvKeyProvider();
  const key = keyProvider.getMasterKey();
  const iv = Buffer.from(ivPart, 'base64url');
  const tag = Buffer.from(tagPart, 'base64url');

  if (iv.length !== IV_BYTES) {
    throw new EncryptionError('IV 长度非法');
  }
  if (tag.length !== TAG_BYTES) {
    throw new EncryptionError('认证标签长度非法');
  }

  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(buildAad(ctx));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(dataPart, 'base64url')),
      decipher.final(),
    ]);
    return plaintext.toString('utf8');
  } catch (error) {
    throw new EncryptionError('解密失败：上下文不匹配或密文已被篡改', { cause: error });
  }
}

/**
 * 密钥指纹：用于在 UI 上展示「哪个密钥」，而不泄露密钥本身。
 * 例：`sk-...a1b2` 的展示形式由调用方决定，这里只给稳定哈希前 8 位。
 */
export function secretFingerprint(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 16);
}

/** 给用户看的密钥掩码，只暴露头尾。 */
export function maskSecret(secret: string, visible = 4): string {
  if (secret.length <= visible * 2) return '•'.repeat(secret.length);
  return `${secret.slice(0, visible)}${'•'.repeat(8)}${secret.slice(-visible)}`;
}

// ---------------------------------------------------------------------------
// 哈希工具（API Key / 邀请 token / 会话 token）
// ---------------------------------------------------------------------------

/**
 * 对不可猜测的高熵 token 做哈希。
 *
 * 注意：**不要**用这个函数哈希用户密码——密码要用 argon2id（见 @orbit/api/lib/password）。
 * 这里的目标是「数据库泄露后无法反推 token」，对 256 bit 随机串用 SHA-256 足够。
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** 常量时间比较，防时序侧信道。长度不同直接返回 false。 */
export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** 生成带前缀的 API Key：`orb_sk_<32字节base64url>`，返回明文与哈希。 */
export function generateApiKey(prefix = 'orb_sk'): { token: string; hash: string; prefix: string } {
  const secret = randomBytes(32).toString('base64url');
  const token = `${prefix}_${secret}`;
  return { token, hash: hashToken(token), prefix: `${prefix}_${secret.slice(0, 6)}` };
}

/** 生成一次性 token（邀请、邮箱验证、密码重置）。 */
export function generateOneTimeToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token) };
}

/** 生成 Webhook 签名密钥。 */
export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString('base64url')}`;
}
