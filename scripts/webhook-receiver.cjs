/**
 * Webhook 接收器（本地演练用）。
 *
 * 不做任何截断 —— 早期版本用 slice(0,60) 打印签名，
 * 导致验证时"看起来相同但验证失败"，浪费了排查时间。
 * 接收方必须拿到完整签名才能验签。
 */
const http = require('node:http');
const fs = require('node:fs');

const LOG = process.env.WH_LOG ?? 'E:/新建文件夹/.data/webhook-received.jsonl';
const PORT = Number(process.env.WH_PORT ?? 4500);

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const signature = req.headers['x-orbit-signature'] || '';

    const record = {
      path: req.url,
      method: req.method,
      signature,
      bodyLength: rawBody.length,
      rawBody,
      at: new Date().toISOString(),
    };

    // 落成 JSONL：验证脚本可以直接读原始字节，不会被日志截断影响
    fs.appendFileSync(LOG, `${JSON.stringify(record)}\n`);

    console.log('[WEBHOOK] 收到投递');
    console.log('  signature:', signature);
    console.log('  bodyLength:', rawBody.length);

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`接收器已启动: http://127.0.0.1:${PORT}/hook`);
  console.log(`记录文件: ${LOG}`);
});
