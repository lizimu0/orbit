import { connect } from 'node:net';
import { env } from './env.js';
import { logger } from './logger.js';

/**
 * 发一封纯文本邮件。
 *
 * 不引入 SMTP 库：只用 SMTP 的 MAIL/RCPT/DATA，够验证信和重置信。
 * 连不上（开发机没开 Mailpit）时不抛错，注册和重置流程不因此失败。
 *
 * ── ⚠️ 失败时**不记录正文**（P1）──
 *
 *   早期这里把 `text` 整个打进 warn 日志，注释写着"开发环境可从这里取出链接"。
 *   问题是它**不区分环境**：生产 SMTP 抖一下，日志里就会出现
 *   「重置 Orbit 密码」的完整重置链接 ——
 *
 *     · 谁重置了密码，谁就有一小时有效的改密链接；拿到日志的人可直接接管账号
 *     · 日志通常被采集进集中存储（Loki/CloudWatch/ELK），保留期远长于 1 小时
 *     · 同一段逻辑还发邮箱验证链接，泄露=可验证任意邮箱归属
 *
 *   这是典型的凭据落入日志（CWE-532）。开发期想看链接有更好的办法：
 *   跑本地 Mailpit（docker compose 已内置，http://localhost:8025），
 *   邮件在那里可见，不经过日志。
 *
 *   现在：只记录收件人与主题（足够排障），以及一条明确的排查指引。
 *   若确实需要开发期链接，设 `MAIL_LOG_BODY=1` 显式开启，且**生产默认关闭**。
 */
const logBodyInDev = process.env.MAIL_LOG_BODY === '1' && env.NODE_ENV !== 'production';

export async function sendMail(input: {
  to: string;
  subject: string;
  text: string;
}): Promise<void> {
  const from = env.SMTP_FROM;
  try {
    await smtpSend({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      ...(env.SMTP_USER ? { user: env.SMTP_USER } : {}),
      ...(env.SMTP_PASSWORD ? { password: env.SMTP_PASSWORD } : {}),
      from,
      to: input.to,
      subject: input.subject,
      text: input.text,
    });
  } catch (error) {
    logger.warn(
      {
        err: error instanceof Error ? error.message : String(error),
        to: input.to,
        subject: input.subject,
        // ⚠️ 绝不无条件记录 text：里面含一次性凭据（重置/验证链接）
        ...(logBodyInDev ? { text: input.text } : {}),
      },
      logBodyInDev
        ? '邮件发送失败，正文已写入日志（MAIL_LOG_BODY=1，仅非生产环境）'
        : '邮件发送失败（正文含凭据，不落日志）。本地调试请看 Mailpit http://localhost:8025，' +
            '或临时设置 MAIL_LOG_BODY=1（生产环境该开关无效）',
    );
  }
}

function mailbox(value: string): string {
  const wrapped = /<([^>]+)>/.exec(value);
  return (wrapped?.[1] ?? value).trim();
}

function smtpSend(input: {
  host: string;
  port: number;
  user?: string;
  password?: string;
  from: string;
  to: string;
  subject: string;
  text: string;
}): Promise<void> {
  const from = mailbox(input.from);
  const body = [
    `From: ${input.from}`,
    `To: ${input.to}`,
    `Subject: ${input.subject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    input.text.replace(/^\./gm, '..'),
    '.',
  ].join('\r\n');

  return new Promise((resolve, reject) => {
    const socket = connect({ host: input.host, port: input.port });
    let step = 0;
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`SMTP 连接超时 ${input.host}:${input.port}`));
    }, 2_000);

    const commands = [
      `EHLO orbit`,
      ...(input.user && input.password
        ? [
            'AUTH LOGIN',
            Buffer.from(input.user).toString('base64'),
            Buffer.from(input.password).toString('base64'),
          ]
        : []),
      `MAIL FROM:<${from}>`,
      `RCPT TO:<${input.to}>`,
      'DATA',
      body,
      'QUIT',
    ];

    const fail = (error: Error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };

    socket.on('error', fail);
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (!buffer.includes('\n')) return;
      const line = buffer.trim();
      buffer = '';
      const code = Number(line.slice(0, 3));
      if (code >= 400) {
        fail(new Error(`SMTP ${line}`));
        return;
      }
      const command = commands[step];
      step += 1;
      if (!command) {
        clearTimeout(timer);
        socket.end();
        resolve();
        return;
      }
      socket.write(`${command}\r\n`);
    });
  });
}
