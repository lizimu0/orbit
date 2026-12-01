import { connect, type Socket } from 'node:net';
import { type TLSSocket, connect as tlsConnect } from 'node:tls';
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

/** TLS 握手 + SMTP 往返的总超时。比纯明文宽松，握手本身就要若干往返。 */
const SMTP_TIMEOUT_MS = 10_000;

/**
 * 发送结果。
 *
 * ⚠️ **失败必须能被调用方看到（第六次复审 P2）。**
 *
 *   早期 `sendMail` 捕获异常后只打日志、**不抛出也不返回结果**，
 *   于是 `requestPasswordReset` 无论如何都返回 `{ sent: true }`。
 *
 *   后果：SMTP 配置错误 / 网络不通 / 被服务商拒信时，
 *   用户看到"已发送"，实际什么都没收到 ——
 *   然后一直等一封永远不会来的邮件，也不会去检查垃圾箱之外的问题。
 *   客服拿到的信息同样是"系统说发出去了"，排查从错误前提出发。
 *
 *   现在返回结构化结果，由调用方决定对外怎么表达
 *   （找回密码接口**不能**因此暴露"该邮箱是否存在"，见那里的说明）。
 */
export interface SendMailResult {
  ok: boolean;
  /** 失败原因（仅用于日志/内部接口，不要直接透给终端用户） */
  error?: string;
}

export async function sendMail(input: {
  to: string;
  subject: string;
  text: string;
}): Promise<SendMailResult> {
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
    return { ok: true };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn(
      {
        err: reason,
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
    return { ok: false, error: reason };
  }
}

function mailbox(value: string): string {
  const wrapped = /<([^>]+)>/.exec(value);
  return (wrapped?.[1] ?? value).trim();
}

/** 能否接受"明文连接"：只允许本地回环（开发机的 Mailpit 没有证书）。 */
function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

/**
 * SMTP 发送一条纯文本邮件。
 *
 * ── ⚠️ 必须支持 TLS（复审 P1）──
 *
 *   早期这里只有 `connect()` —— **明文 TCP**，无 STARTTLS、无隐式 TLS：
 *
 *     · `AUTH LOGIN` 的用户名与密码是 **base64（不是加密）**，明文过网
 *     · 邮件正文（含一次性重置链接）同样明文
 *     · 任何在链路中间的人（同网段、运营商、被劫持的 DNS）都能读到
 *
 *   这不是"安全性偏低"，而是**凭据直接泄露**：拿到 SMTP 凭据就能冒充平台
 *   发任意邮件；拿到重置链接就能接管账号。
 *   主流服务商（SES / SendGrid / 企业邮箱）也都强制 TLS，
 *   明文连接通常直接被拒（`530 Must issue a STARTTLS command first`）。
 *
 * ── 三种连接模式 ──
 *
 *   1. `SMTP_SECURE=true` 或端口 465 → **隐式 TLS**（SMTPS，建连即握手）
 *   2. EHLO 宣告 `STARTTLS` → **升级为 TLS** 后再认证与发信
 *   3. 都不成立：
 *        · 回环地址（localhost/127.0.0.1/::1）→ 允许明文 + warn
 *        · 其他主机 → **拒绝发送**（宁可发不出去，也不明文送凭据）
 *
 *   第 3 条的取舍：开发机没有证书是常态，强制 TLS 会让本地完全无法调试；
 *   但"允许明文"必须是**显式且只对回环**的，不能靠默认值偷偷放行。
 */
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

  const implicitTls = env.SMTP_SECURE || input.port === 465;

  return new Promise((resolve, reject) => {
    let socket: Socket | TLSSocket;
    let encrypted = false;
    let settled = false;
    let buffer = '';

    const timer = setTimeout(() => {
      finish(new Error(`SMTP 超时 ${input.host}:${input.port}`));
    }, SMTP_TIMEOUT_MS);
    timer.unref?.();

    function finish(error?: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    }

    /** 把明文 socket 升级成 TLS；失败则整体失败 */
    function upgradeToTls(plain: Socket): void {
      const secured = tlsConnect({
        socket: plain,
        servername: input.host,
        // rejectUnauthorized 保持默认 true —— 关掉它等于"加密但不认证"，
        // 中间人照样能冒充服务端。证书有问题就该失败，而不是降级。
      });
      secured.once('secureConnect', () => {
        encrypted = true;
        socket = secured;
        attach(secured);
        // RFC 3207：STARTTLS 成功后客户端必须丢弃之前的 EHLO 状态，重新 EHLO
        resetToEhlo();
        secured.write('EHLO orbit\r\n');
      });
      secured.once('error', (error: Error) => finish(error));
    }

    /**
     * 会话状态机。
     *
     * 用「等哪个响应 → 发哪条命令」的显式阶段推进，而不是把命令串进数组
     * 按下标走 —— 因为 STARTTLS 会让流程分叉（要额外一次往返并重置阶段），
     * 数组下标模型表达不了。
     */
    type Phase =
      | 'greeting'
      | 'ehlo'
      | 'starttls'
      | 'afterTlsEhlo'
      | 'auth'
      | 'authUser'
      | 'authPass'
      | 'mailFrom'
      | 'rcptTo'
      | 'data'
      | 'body'
      | 'quit'
      | 'done';

    let phase: Phase = 'greeting';
    /** EHLO 响应里是否宣告了 STARTTLS（多行响应要拼完整才能判断） */
    let ehloBuffer = '';
    let startTlsOffered = false;

    function resetToEhlo(): void {
      phase = 'afterTlsEhlo';
      ehloBuffer = '';
    }

    function advance(): void {
      switch (phase) {
        case 'greeting':
          // 220 ready → 打招呼
          phase = 'ehlo';
          ehloBuffer = '';
          socket.write('EHLO orbit\r\n');
          return;
        case 'ehlo': {
          /**
           * 走到这里说明 EHLO 的**最后一行**已经收齐（续行已在消费层
           * 累积进 `ehloBuffer` 并被 `continue` 跳过），
           * 所以能力列表是完整的，可以直接判断 STARTTLS。
           */
          if (/STARTTLS/i.test(ehloBuffer)) startTlsOffered = true;
          ehloBuffer = '';

          if (!encrypted && startTlsOffered) {
            phase = 'starttls';
            socket.write('STARTTLS\r\n');
            return;
          }
          assertSafeTransport();
          beginAuthOrMail();
          return;
        }
        case 'starttls':
          // 220 → 升级
          upgradeToTls(socket as Socket);
          phase = 'afterTlsEhlo';
          return;
        case 'afterTlsEhlo':
          /**
           * STARTTLS 建成后重新 EHLO 的响应。
           *
           * 这里**不应**再升级（已经加密了）—— `encrypted` 为 true，
           * 下面 if 的条件不成立，直接进入认证/发信。
           * `ehloBuffer` 仍需清空，避免内容串到下一次判断。
           */
          startTlsOffered = /STARTTLS/i.test(ehloBuffer);
          ehloBuffer = '';
          assertSafeTransport();
          beginAuthOrMail();
          return;
        case 'auth':
          phase = 'authUser';
          socket.write(`${Buffer.from(input.user ?? '').toString('base64')}\r\n`);
          return;
        case 'authUser':
          phase = 'authPass';
          socket.write(`${Buffer.from(input.password ?? '').toString('base64')}\r\n`);
          return;
        case 'authPass':
          phase = 'mailFrom';
          socket.write(`MAIL FROM:<${from}>\r\n`);
          return;
        case 'mailFrom':
          phase = 'rcptTo';
          socket.write(`RCPT TO:<${input.to}>\r\n`);
          return;
        case 'rcptTo':
          phase = 'data';
          socket.write('DATA\r\n');
          return;
        case 'data':
          phase = 'body';
          socket.write(`${body}\r\n`);
          return;
        case 'body':
          phase = 'quit';
          socket.write('QUIT\r\n');
          return;
        case 'quit':
        case 'done':
          phase = 'done';
          finish();
          return;
      }
    }

    /** 认证 / 直接发信 —— 取决于是否配了凭据 */
    function beginAuthOrMail(): void {
      if (input.user && input.password) {
        phase = 'auth';
        socket.write('AUTH LOGIN\r\n');
        return;
      }
      phase = 'mailFrom';
      socket.write(`MAIL FROM:<${from}>\r\n`);
    }

    /**
     * 明文传输的最终裁决。
     *
     * 不在 EHLO 阶段就抛错而是延到"马上要发敏感数据之前"，
     * 是为了让错误信息更准确（此时已确认服务端没宣告 STARTTLS）。
     */
    function assertSafeTransport(): void {
      if (encrypted || implicitTls) return;
      if (isLoopback(input.host)) {
        logger.warn(
          { host: input.host, port: input.port },
          'SMTP 未启用 TLS，凭据与正文以明文传输（仅限本地开发）',
        );
        return;
      }
      throw new Error(
        `SMTP ${input.host}:${input.port} 未提供 TLS，拒绝以明文发送凭据。` +
          '请改用 587 (STARTTLS) 或 465 (SMTPS)，或设置 SMTP_SECURE=true；' +
          '仅本地回环地址允许明文。',
      );
    }

    /**
     * 处理缓冲里的一行 SMTP 响应。
     *
     * ⚠️ **多行响应的续行判定必须在所有阶段生效（复审 P2）。**
     *
     *   RFC 5321 允许任何响应是多行（`220-xxx\r\n220 yyy`）。
     *   上一版只在 `ehlo` 阶段拼接续行，其余阶段**逐行推进状态机**：
     *
     *     服务端发 `220-foo\r\n220 bar\r\n`
     *     → 读到第 1 行就 `advance()` 到 ehlo 并发出 EHLO
     *     → 第 2 行 `220 bar` 随即被当成 **EHLO 的响应**处理
     *     → 状态机整体错位一格，后续 AUTH / MAIL / DATA 全部对不上
     *
     *   症状极隐蔽：多数服务端只发单行 220，所以本地和常见服务商都正常；
     *   而发多行 banner 的（部分企业网关、反垃圾前置）会静默失败或超时。
     *
     *   现在：先判续行（第 4 个字符是 `-`），续行只累积到当前阶段的缓冲、
     *   不推进状态机；只有**最后一行**（第 4 个字符是空格）才 `advance()`。
     *
     * 返回 'stop' 表示应停止消费缓冲里剩余的行（已 finish 或会话结束）。
     */
    function consumeResponseLine(line: string): 'next' | 'stop' {
      /** 续行标记：`250-` 的 `-`；最后一行是 `250 `（空格） */
      const isContinuation = line.length >= 4 && line[3] === '-';

      // EHLO/EHLO 后的能力列表要拼完整才能判断 STARTTLS
      if (phase === 'ehlo' || phase === 'afterTlsEhlo' || phase === 'greeting') {
        ehloBuffer += `${line}\n`;
        if (isContinuation) return 'next';
      } else if (isContinuation) {
        // 其他阶段的多行响应：续行直接忽略（协议里没有需要累积的语义）
        return 'next';
      }

      const code = Number(line.slice(0, 3));
      if (Number.isFinite(code) && code >= 400) {
        finish(new Error(`SMTP ${code}: ${line}`));
        return 'stop';
      }

      try {
        advance();
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
        return 'stop';
      }
      return settled ? 'stop' : 'next';
    }

    function attach(target: Socket | TLSSocket): void {
      target.on('error', (error: Error) => finish(error));
      target.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');

        /**
         * 逐行消费：SMTP 响应以 CRLF 分隔，一个 TCP 包可能含多行。
         */
        let idx = buffer.indexOf('\n');
        while (idx >= 0) {
          const rawLine = buffer.slice(0, idx + 1);
          buffer = buffer.slice(idx + 1);
          const line = rawLine.replace(/\r?\n$/, '');
          idx = buffer.indexOf('\n');

          if (consumeResponseLine(line) === 'stop') return;
        }
      });
    }

    // 隐式 TLS：直接握手，握手成功后才开始会话
    if (implicitTls) {
      socket = tlsConnect({ host: input.host, port: input.port, servername: input.host });
      socket.once('secureConnect', () => {
        encrypted = true;
        attach(socket);
        phase = 'greeting';
      });
      socket.once('error', (error: Error) => finish(error));
      return;
    }

    socket = connect({ host: input.host, port: input.port });
    attach(socket);
  });
}
