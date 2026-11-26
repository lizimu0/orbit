import argon2 from 'argon2';

/**
 * 密码哈希（argon2id）。
 *
 * 参数选择：19 MiB / t=2 / p=1 是 OWASP 推荐的最低档（m=19456 KiB），
 * 单次校验约 30-50ms，能挡住大规模离线爆破又不至于拖垮登录接口。
 * 调参必须走 `needsRehash` + 重新哈希，不能直接改常量了事。
 */

const ARGON2_OPTIONS: argon2.Options = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
};

/** 密码最短长度由 zod schema 保证（8 位），这里再兜一层防御 */
const MIN_PASSWORD_LENGTH = 8;

export async function hashPassword(plain: string): Promise<string> {
  if (plain.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`密码至少 ${MIN_PASSWORD_LENGTH} 个字符`);
  }
  return argon2.hash(plain, ARGON2_OPTIONS);
}

/**
 * 校验密码。**不要**在失败路径里区分「用户不存在」与「密码错误」，
 * 调用方拿到 false 后统一返回同一个错误码，防止账号枚举。
 */
export async function verifyPassword(hash: string, plain: string): Promise<boolean> {
  try {
    // argon2.verify 会根据哈希串自身携带的参数校验，不需要（也不接受）传 type
    return await argon2.verify(hash, plain);
  } catch {
    // 哈希串损坏或格式不识别：当作校验失败，不要抛出泄露细节
    return false;
  }
}

/**
 * 参数升级检测：老用户登录成功后如果发现哈希参数落后，顺手重算并落库。
 */
export function needsRehash(hash: string): boolean {
  try {
    return argon2.needsRehash(hash, ARGON2_OPTIONS);
  } catch {
    return true;
  }
}
