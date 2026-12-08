/**
 * 浏览器端 E2E 验证。
 *
 * ── 为什么需要它 ──
 *
 * 此前 17 个页面只做了「类型检查 + 构建」，从未在浏览器里打开过。
 * TS 通过 ≠ 界面能用。典型问题：
 *   - 运行时错误（访问 undefined 的属性）
 *   - Hook 顺序错误（条件式调用 useState）
 *   - 客户端组件在 hydration 时崩溃
 *   - 表单交互逻辑错误
 * 这些只会在真实浏览器里暴露。
 *
 * ── 测试策略 ──
 *
 * 用**真实 Chrome**（playwright-core + 系统安装的 Chrome）：
 *   1. 构建后的 Next 生产产物 + 启动 next start
 *   2. 监听 console.error 与 pageerror —— 任何运行时错误都算失败
 *   3. 逐个页面访问，验证关键元素渲染
 *   4. 验证交互（点击、输入）不崩溃
 *
 * ⚠️ 不验证后端数据（无真实 API）：所有需要数据的页面会走错误分支。
 *    这也在验证范围内——错误提示必须友好，不能白屏。
 *
 * 用法：node e2e/browser-check.cjs
 */
const { chromium } = require('playwright-core');
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');

let PORT = 3100;
let BASE = '';

/**
 * 找一个空闲端口。
 *
 * 为什么不用固定端口：上一次运行残留的 next 进程会占着端口，
 * 导致下次直接失败（实际踩到过）。动态端口彻底避免这类冲突。
 */
async function findFreePort(start = 3100) {
  for (let port = start; port < start + 50; port += 1) {
    const free = await new Promise((resolve) => {
      const server = net.createServer();
      server.once('error', () => resolve(false));
      server.once('listening', () => {
        server.close(() => resolve(true));
      });
      server.listen(port, '127.0.0.1');
    });
    if (free) return port;
  }
  throw new Error('找不到空闲端口');
}

/** 收集结果 */
const results = [];
function record(name, pass, detail = '') {
  results.push({ name, pass, detail });
  console.log(`${pass ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

/** 启动 Next 生产服务 */
async function startServer() {
  const cwd = path.join(__dirname, '..', 'apps', 'web');
  const nextBin = require.resolve('next/dist/bin/next', { paths: [cwd] });
  const proc = spawn(
    process.execPath,
    [nextBin, 'start', '--hostname', '127.0.0.1', '--port', String(PORT)],
    {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...process.env, NODE_ENV: 'production', PORT: String(PORT) },
    },
  );

  // 轮询等待就绪
  for (let i = 0; i < 40; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (proc.exitCode !== null) throw new Error(`Next 在就绪前退出（${proc.exitCode}）`);
    try {
      const response = await fetch(BASE, { signal: AbortSignal.timeout(2000) });
      if (response.status < 500) return proc;
    } catch {
      // 还没起来
    }
  }
  proc.kill();
  throw new Error('Next 服务未能在 20 秒内启动');
}

/** 单页渲染 + JS 错误检查 */
async function checkPage(browser, target) {
  const context = await browser.newContext();
  const page = await context.newPage();

  // 收集该页面的运行时错误
  const errors = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      // 忽略预期内的网络错误（没有后端）
      if (
        text.includes('Failed to fetch') ||
        text.includes('ERR_CONNECTION_REFUSED') ||
        text.includes('401') ||
        text.includes('NetworkError')
      ) {
        return;
      }
      errors.push(`console: ${text}`);
    }
  });

  try {
    if (target.heading) {
      // 离线验证控制台的页面与错误态。只提供工作区提示，测试不持有任何访问凭证。
      await context.addCookies([{ name: 'orbit_tid', value: 'e2e-offline', url: BASE }]);
    }
    const response = await page.goto(`${BASE}${target.path}`, {
      waitUntil: 'networkidle',
      timeout: 20_000,
    });

    const status = response?.status() ?? 0;
    const body = await page.textContent('body');
    // 跟随 307 后登录页也会返回 200，须同时确认最终路径和目标页自身的内容。
    const pathname = new URL(page.url()).pathname;
    const atTarget = pathname === new URL(target.path, BASE).pathname;
    const hasExpected = target.heading
      ? await page.getByRole('heading', { level: 1, name: target.heading, exact: true }).isVisible()
      : target.expect.test(body ?? '');

    // 关键：不能是白屏。Next 的默认错误页会有 "Application error"
    const isWhiteScreen = !body || body.trim().length < 20;
    const hasAppError = /Application error|Unhandled Runtime Error/i.test(body ?? '');

    record(
      `${target.name} 渲染`,
      status === 200 && atTarget && hasExpected && !isWhiteScreen && !hasAppError,
      `status=${status} path=${pathname}${hasExpected ? '' : ' 缺少目标页内容'}${isWhiteScreen ? ' 白屏' : ''}${hasAppError ? ' 运行时错误页' : ''}`,
    );

    /**
     * 过滤"预期内的业务错误"。
     *
     * 有些页面会故意用无效凭据访问，后端返回 4xx 是**正确行为**
     * （前端据此展示错误提示）。把这类 4xx 当 JS 错误会让检查永远失败，
     * 也会掩盖真正的渲染异常。
     *
     * `target.allowConsole` 是需要放行的模式数组；未声明则一个都不放行。
     */
    const allowed = target.allowConsole ?? [];
    const unexpected = errors.filter((e) => !allowed.some((pattern) => pattern.test(e)));

    record(
      `${target.name} 无 JS 错误`,
      unexpected.length === 0,
      unexpected.slice(0, 2).join(' | ') ||
        (errors.length > 0 ? `仅预期内错误 ${errors.length} 条` : '无'),
    );
  } catch (error) {
    record(`${target.name} 渲染`, false, String(error).slice(0, 100));
  } finally {
    await context.close();
  }
}

/** 登录页表单交互验证 */
async function checkLoginInteraction(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  try {
    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle', timeout: 20_000 });

    const emailInput = page.locator('input[type="email"], input[name="email"]').first();
    const passwordInput = page.locator('input[type="password"]').first();

    const hasEmail = (await emailInput.count()) > 0;
    const hasPassword = (await passwordInput.count()) > 0;
    record('登录页有邮箱与密码输入框', hasEmail && hasPassword);

    if (hasEmail) {
      await emailInput.fill('test@example.com');
      const value = await emailInput.inputValue();
      record('邮箱输入框可输入', value === 'test@example.com', value);
    }

    // 提交按钮存在且可点击（不真的提交，因为没有后端）
    const submit = page.locator('button[type="submit"]').first();
    const hasSubmit = (await submit.count()) > 0;
    record('登录页有提交按钮', hasSubmit);

    record('登录页交互无 JS 错误', errors.length === 0, errors[0] ?? '无');
  } catch (error) {
    record('登录页交互', false, String(error).slice(0, 100));
  } finally {
    await context.close();
  }
}

/** 客户端路由导航：点击链接不整页刷新 */
async function checkClientNav(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle', timeout: 20_000 });
    // 找一个指向注册页的链接
    const registerLink = page.locator('a[href*="register"]').first();
    if ((await registerLink.count()) > 0) {
      await registerLink.click();
      await page.waitForURL(/register/, { timeout: 10_000 });
      record('登录 → 注册 导航', page.url().includes('register'), page.url());
    } else {
      record('登录 → 注册 导航', false, '未找到注册链接');
    }
  } catch (error) {
    record('客户端路由导航', false, String(error).slice(0, 100));
  } finally {
    await context.close();
  }
}

/** 响应式：窄屏不出现横向滚动 */
async function checkMobileLayout(browser) {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const page = await context.newPage();
  try {
    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle', timeout: 20_000 });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
    );
    record('移动端无横向溢出', !overflow, overflow ? '出现横向滚动' : 'OK');
  } catch (error) {
    record('移动端布局', false, String(error).slice(0, 100));
  } finally {
    await context.close();
  }
}

async function main() {
  PORT = await findFreePort(3100);
  /**
   * ⚠️ **必须用 `localhost`，不能用 `127.0.0.1`。**
   *
   *   两者在浏览器里是**不同的 origin**：
   *     `localhost:3100` ≠ `127.0.0.1:3100`
   *
   *   而 API 的 CORS 白名单来自 `APP_URL` + `CORS_ORIGINS`，
   *   `.env` 里配的是 `http://localhost:3000`。
   *   用 127.0.0.1 访问时浏览器发出的 `/v1/auth/me` 全部被 CORS 拦下：
   *     Access to fetch at 'http://localhost:4000/v1/auth/me' from origin
   *     'http://127.0.0.1:3100' has been blocked by CORS policy
   *
   *   表现是一个和功能完全无关的失败（"接受邀请页有 JS 错误"），
   *   非常容易误判为产品缺陷。
   */
  BASE = `http://localhost:${PORT}`;

  console.log(`启动 Next 生产服务（端口 ${PORT}）…`);
  const server = await startServer();
  console.log(`服务已就绪: ${BASE}\n`);

  let browser;
  try {
    browser = await chromium.launch({
      ...(process.env.CHROME_PATH
        ? { executablePath: process.env.CHROME_PATH }
        : { channel: 'chrome' }),
      headless: true,
    });
    // -----------------------------------------------------------------------
    // 页面清单：路径 + 期望出现的文案/元素
    // -----------------------------------------------------------------------
    const pages = [
      { path: '/login', expect: /登录|邮箱/, name: '登录页' },
      { path: '/register', expect: /注册|创建/, name: '注册页' },
      { path: '/dashboard', heading: '工作空间概览', name: '概览页' },
      { path: '/playground', heading: '对话调试台', name: '对话页' },
      { path: '/projects', heading: '项目管理', name: '项目页' },
      { path: '/knowledge', heading: '知识库', name: '知识库页' },
      { path: '/agents', heading: 'Agent 编排', name: 'Agent 页' },
      { path: '/runs', heading: '运行记录', name: '运行记录页' },
      { path: '/usage', heading: '用量分析', name: '用量页' },
      { path: '/billing', heading: '账单管理', name: '账单页' },
      { path: '/audit', heading: '审计日志', name: '审计页' },
      { path: '/settings', heading: '工作区设置', name: '设置页' },
      /**
       * `?token=invalid` 是**故意**的无效凭据：
       * 页面会调 `previewInvitation`，后端 schema 校验格式 → 422，
       * 前端据此显示"邀请链接无效"。
       *
       * 这个 422 是**预期内的业务错误**，不能算 JS 错误 ——
       * 否则这条检查会永远失败，掩盖真正的渲染异常。
       *
       * 这里只允许这一个已知的 4xx；其他任何 console error 仍然算失败。
       */
      {
        path: '/accept-invite?token=invalid',
        expect: /邀请/,
        name: '接受邀请页',
        allowConsole: [/status of 422/, /invitations\/preview/],
      },
    ];

    for (const target of pages) {
      await checkPage(browser, target);
    }

    // -----------------------------------------------------------------------
    // 交互验证：登录页表单可输入、按钮可点击
    // -----------------------------------------------------------------------
    await checkLoginInteraction(browser);

    // -----------------------------------------------------------------------
    // 客户端路由导航：点击链接不整页刷新
    // -----------------------------------------------------------------------
    await checkClientNav(browser);

    // -----------------------------------------------------------------------
    // 响应式：窄屏不出现横向滚动
    // -----------------------------------------------------------------------
    await checkMobileLayout(browser);
  } finally {
    try {
      await browser?.close();
    } finally {
      server.kill();
    }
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
  console.log('浏览器 E2E 验证通过 ✅');
}

main().catch((error) => {
  console.error('\n验证脚本异常：', error);
  process.exit(1);
});
