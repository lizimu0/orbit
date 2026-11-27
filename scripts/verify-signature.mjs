/**
 * 验证 webhook 签名（模拟接收方）。
 *
 * 接收方拿到 secret 后要：
 *   1. 从 X-Orbit-Signature 取 t 与 v1
 *   2. 检查时间戳新鲜度（防重放）
 *   3. 用 `${t}.${rawBody}` 算 HMAC-SHA256
 *   4. 常量时间比较
 *
 * 这个脚本验证的是「平台的签名算法与文档一致」。
 */
import crypto from 'node:crypto';

const secret = process.argv[2];
const signature = process.argv[3];
const rawBody = process.argv[4];

if (!secret || !signature) {
  console.error('用法: node verify-signature.mjs <secret> "<signature>" "<rawBody>"');
  process.exit(1);
}

const parsed = /^t=(\d+),v1=([a-f0-9]+)$/.exec(signature);
if (!parsed) {
  console.error('❌ 签名格式不符（期望 t=<unix>,v1=<hex>）');
  process.exit(1);
}

const t = parsed[1];
const v1 = parsed[2];

// 1. 时间戳新鲜度
const age = Math.floor(Date.now() / 1000) - Number(t);
console.log(`时间戳年龄: ${age} 秒 ${age >= 0 && age < 300 ? '✅' : '❌ 超出 5 分钟'}`);

// 2. 计算 HMAC
const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');

// 3. 常量时间比较
const a = Buffer.from(expected, 'hex');
const b = Buffer.from(v1, 'hex');
const match = a.length === b.length && crypto.timingSafeEqual(a, b);

console.log(`计算值: ${expected.slice(0, 32)}...`);
console.log(`收到值: ${v1.slice(0, 32)}...`);
console.log(`签名验证: ${match ? '✅ 通过' : '❌ 失败'}`);

process.exit(match ? 0 : 1);
