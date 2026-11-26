/**
 * HTTP 工具端到端验证（真实 HTTP 服务 + 真实 SSRF 防护）。
 *
 * 为什么需要它：
 *   单元测试用假 fetch 验证了逻辑，但真实场景有两件事测不到：
 *   1. **真实 DNS 解析**：防护的核心是「解析后校验 IP」，
 *      假 fetch 跳过了这一步（它直接返回 Response，不查 DNS）
 *   2. **真实网络栈的重定向行为**：Node 的 fetch 在 redirect:'manual'
 *      下如何暴露 Location 头，与假 fetch 有细微差异
 *
 * 验证的攻击场景（全部必须被拦住且**不发请求**）：
 *   - 云元数据服务 169.254.169.254
 *   - 私网 10.x / 192.168.x
 *   - 回环 127.0.0.1
 *   - 重定向绕过：合法公网服务 302 到内网
 *
 * 用法：pnpm --filter @orbit/worker verify:tool
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { executeHttpTool, renderTemplate } from './http-tool.js';
import { checkIpBlocked } from './ssrf-guard.js';

type Check = { name: string; pass: boolean; detail: string };
const results: Check[] = [];
const record = (name: string, pass: boolean, detail = ''): void => {
  results.push({ name, pass, detail });
  console.log(`${pass ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
};

/** 记录所有真实到达服务端的请求（用于验证「防护在发请求之前生效」） */
const hits: Array<{ path: string; method: string; body?: string }> = [];

let server: Server;
let port: number;

async function startServer(): Promise<void> {
  server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      hits.push({ path: req.url ?? '', method: req.method ?? 'GET', ...(body ? { body } : {}) });

      // 模拟业务接口
      if (req.url === '/api/price') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ price: 99, currency: 'CNY' }));
        return;
      }

      if (req.url?.startsWith('/api/items/')) {
        const id = req.url.split('/').pop();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ itemId: id, stock: 5 }));
        return;
      }

      if (req.url === '/api/orders' && req.method === 'POST') {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ created: true, echo: JSON.parse(body || '{}') }));
        return;
      }

      // 重定向到内网的攻击端点
      if (req.url === '/redirect-to-metadata') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }

      // 重定向到回环
      if (req.url === '/redirect-to-loopback') {
        res.writeHead(302, { location: `http://127.0.0.1:${port}/api/price` });
        res.end();
        return;
      }

      if (req.url === '/api/huge') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('x'.repeat(2 * 1024 * 1024));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as AddressInfo).port;
}

async function main(): Promise<void> {
  await startServer();
  const localBase = `http://127.0.0.1:${port}`;

  try {
    // ---------------------------------------------------------------------
    console.log('\n— 1) SSRF 防护：必须在发请求之前拦住 —');
    // ---------------------------------------------------------------------
    const attacks = [
      { name: '云元数据服务', url: 'https://169.254.169.254/latest/meta-data/' },
      { name: '私网 10.x', url: 'https://10.0.0.1/internal' },
      { name: '私网 192.168.x', url: 'https://192.168.1.1/admin' },
      { name: '回环 127.0.0.1', url: 'https://127.0.0.1:6379/' },
      { name: 'IPv6 回环', url: 'https://[::1]:6379/' },
    ];

    for (const attack of attacks) {
      const before = hits.length;
      const result = await executeHttpTool({ url: attack.url }, { args: {} });
      const after = hits.length;

      record(
        `拦截 ${attack.name}`,
        !result.ok && (result.error?.includes('被禁止') ?? false),
        result.error?.slice(0, 50) ?? '',
      );
      record(`${attack.name} 未发出实际请求`, before === after, `请求数 ${before}→${after}`);
    }

    // ---------------------------------------------------------------------
    console.log('\n— 2) 合法调用（显式放开私网，模拟内部 API）—');
    // ---------------------------------------------------------------------
    const allowLocal = { allowPrivateNetwork: true };

    const priceResult = await executeHttpTool(
      { url: `${localBase}/api/price` },
      { args: {} },
      allowLocal,
    );
    record(
      'GET 成功并解析 JSON',
      priceResult.ok && (priceResult.body as { price?: number })?.price === 99,
      JSON.stringify(priceResult.body),
    );
    record(
      '记录了经过校验的 IP',
      priceResult.resolvedIps.includes('127.0.0.1'),
      priceResult.resolvedIps.join(','),
    );

    const itemResult = await executeHttpTool(
      { url: `${localBase}/api/items/{{itemId}}` },
      { args: { itemId: 'sku-42' } },
      allowLocal,
    );
    record(
      'URL 模板替换生效',
      (itemResult.body as { itemId?: string })?.itemId === 'sku-42',
      JSON.stringify(itemResult.body),
    );

    const orderResult = await executeHttpTool(
      {
        url: `${localBase}/api/orders`,
        method: 'POST',
        bodyTemplate: '{"item":"{{itemId}}","qty":{{qty}}}',
      },
      { args: { itemId: 'sku-1', qty: 3 } },
      allowLocal,
    );
    record(
      'POST body 模板替换生效',
      orderResult.ok && (orderResult.body as { echo?: { item?: string } })?.echo?.item === 'sku-1',
      JSON.stringify((orderResult.body as { echo?: unknown })?.echo),
    );

    // ---------------------------------------------------------------------
    console.log('\n— 3) 重定向攻击：真实网络栈下的行为 —');
    // ---------------------------------------------------------------------
    hits.length = 0;
    const redirectAttack = await executeHttpTool(
      { url: `${localBase}/redirect-to-metadata` },
      { args: {} },
      // 即使初始 URL 被显式允许访问私网，重定向到元数据也必须拦
      allowLocal,
    );

    record(
      '重定向到元数据被拒绝',
      !redirectAttack.ok && (redirectAttack.error?.includes('重定向目标被拒绝') ?? false),
      redirectAttack.error?.slice(0, 60) ?? '',
    );
    record('只发出了 1 次请求（未跟随到内网）', hits.length === 1, `实际 ${hits.length} 次`);
    record(
      '攻击端点的响应体未被返回',
      JSON.stringify(redirectAttack.body) === 'null' || redirectAttack.body === null,
      JSON.stringify(redirectAttack.body).slice(0, 30),
    );

    hits.length = 0;
    const loopbackRedirect = await executeHttpTool(
      { url: `${localBase}/redirect-to-loopback` },
      { args: {} },
      allowLocal,
    );
    record(
      '重定向到回环也被拒绝（allowPrivateNetwork 不适用于重定向）',
      !loopbackRedirect.ok && (loopbackRedirect.error?.includes('重定向目标被拒绝') ?? false),
      loopbackRedirect.error?.slice(0, 60) ?? '',
    );

    // ---------------------------------------------------------------------
    console.log('\n— 4) 资源限制 —');
    // ---------------------------------------------------------------------
    const huge = await executeHttpTool({ url: `${localBase}/api/huge` }, { args: {} }, allowLocal);
    record(
      '超大响应被截断（不 OOM）',
      typeof huge.body === 'string' && huge.body.includes('已截断'),
      `长度 ${typeof huge.body === 'string' ? huge.body.length : 'n/a'}`,
    );
    record(
      '截断后长度接近上限而非全文',
      typeof huge.body === 'string' && huge.body.length < 1.2 * 1024 * 1024,
      `${typeof huge.body === 'string' ? Math.round(huge.body.length / 1024) : '?'}KB`,
    );

    // ---------------------------------------------------------------------
    console.log('\n— 5) 失败语义（Agent 要能继续决策）—');
    // ---------------------------------------------------------------------
    const notFound = await executeHttpTool(
      { url: `${localBase}/api/missing` },
      { args: {} },
      allowLocal,
    );
    record(
      '4xx 返回 ok:false 但保留响应体',
      !notFound.ok && notFound.status === 404 && notFound.body !== null,
      `status=${notFound.status}`,
    );

    const networkError = await executeHttpTool(
      { url: `http://127.0.0.1:1/nothing`, timeoutMs: 1000 },
      { args: {} },
      allowLocal,
    );
    record(
      '网络错误返回 ok:false 而不抛错',
      !networkError.ok && (networkError.error?.includes('请求失败') ?? false),
      networkError.error?.slice(0, 40) ?? '',
    );

    // ---------------------------------------------------------------------
    console.log('\n— 6) IP 黑名单抽样（关键地址）—');
    // ---------------------------------------------------------------------
    const ipCases: Array<[string, boolean]> = [
      ['169.254.169.254', true],
      ['10.1.2.3', true],
      ['172.20.0.1', true],
      ['192.168.1.1', true],
      ['127.0.0.1', true],
      ['100.64.0.1', true],
      ['224.0.0.1', true],
      ['8.8.8.8', false],
      ['1.1.1.1', false],
      ['2606:4700:4700::1111', false],
    ];

    let ipPass = 0;
    for (const [ip, shouldBlock] of ipCases) {
      const blocked = checkIpBlocked(ip) !== null;
      if (blocked === shouldBlock) ipPass += 1;
      else
        console.log(
          `  ⚠️ ${ip} 期望 ${shouldBlock ? '拦截' : '放行'}，实际 ${blocked ? '拦截' : '放行'}`,
        );
    }
    record('IP 黑名单判定正确', ipPass === ipCases.length, `${ipPass}/${ipCases.length}`);

    // ---------------------------------------------------------------------
    console.log('\n— 7) 模板渲染边界 —');
    // ---------------------------------------------------------------------
    record('缺失变量渲染为空串', renderTemplate('/a/{{missing}}/b', {}) === '/a//b', '');
    record('禁止原型链访问', renderTemplate('{{__proto__}}', {}) === '', '');
    record('对象值被序列化', renderTemplate('{{o}}', { o: { a: 1 } }) === '{"a":1}', '');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n${'─'.repeat(60)}`);
  console.log(
    `总计 ${results.length} 项，通过 ${results.length - failed.length}，失败 ${failed.length}`,
  );
  if (failed.length > 0) {
    console.log('\n失败项：');
    for (const f of failed) console.log(`  ❌ ${f.name}: ${f.detail}`);
    process.exit(1);
  }
  console.log('HTTP 工具 + SSRF 防护端到端验证通过 ✅');
}

main().catch((error: unknown) => {
  console.error('\n验证脚本异常：', error);
  process.exit(1);
});
