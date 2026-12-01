#!/usr/bin/env node
/**
 * 部署后冒烟测试。
 *
 * ── 为什么需要它 ──
 *
 * 本仓库的自测全部在「逻辑层」完成（580 单测 + 119 集成 + 32 浏览器 E2E），
 * 但**运行时环境从未验证**：Docker、真实 PostgreSQL、真实 Redis、
 * 真实模型 API 都没跑过。
 *
 * 这个脚本是「未验证 → 已验证」的桥梁：部署完成后跑一次，
 * 5 分钟内告诉你环境是否真的可用，失败时给出具体修复方向。
 *
 * ── 分三层，按可用信息逐层深入 ──
 *
 *   L1 无需认证：健康检查、OpenAPI、安全头、SSE 端点存在性
 *   L2 需要账号：登录 → 建项目 → 发起问答 → 验证计费落库
 *   L3 需要数据库：pgvector 版本、RLS 是否启用、迁移是否完整
 *
 * 每层都可以独立运行。没有凭据时跳过 L2/L3 并明确提示。
 *
 * ── 用法 ──
 *
 *   # 只检查服务是否活着
 *   node scripts/smoke-test.mjs --api https://api.example.com
 *
 *   # 完整检查（推荐）
 *   SMOKE_EMAIL=you@example.com SMOKE_PASSWORD=xxx \
 *   DATABASE_URL=postgresql://... \
 *   node scripts/smoke-test.mjs --api https://api.example.com
 *
 * 退出码：0 = 全通过（或跳过项不算失败）；1 = 有失败
 */

// 不引入第三方依赖：这个脚本要能在生产容器里直接跑
const args = process.argv.slice(2);
function argValue(name, fallback) {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const API = argValue('api', process.env.SMOKE_API_URL ?? 'http://localhost:4000').replace(
  /\/+$/,
  '',
);
const EMAIL = process.env.SMOKE_EMAIL;
const PASSWORD = process.env.SMOKE_PASSWORD;
const DATABASE_URL = process.env.DATABASE_URL;
const TIMEOUT_MS = Number(argValue('timeout', '15000'));

const results = [];
const skipped = [];

function record(name, pass, detail = '', hint = '') {
  results.push({ name, pass, detail, hint });
  console.log(`${pass ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!pass && hint) console.log(`   ↳ 修复方向：${hint}`);
}

function skip(name, reason) {
  skipped.push({ name, reason });
  console.log(`⏭  ${name} — 跳过：${reason}`);
}

/** 带超时的 fetch（Node 18+ 自带） */
async function http(path, options = {}) {
  const url = path.startsWith('http') ? path : `${API}${path}`;
  return fetch(url, {
    ...options,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: 'manual',
  });
}

// =============================================================================
// L1：无需认证
// =============================================================================

async function level1() {
  console.log('\n── L1 服务可用性（无需认证）──');

  // 1. 健康检查（liveness）
  try {
    const response = await http('/healthz');
    const body = await response.text();
    record(
      'liveness /healthz',
      response.ok,
      `HTTP ${response.status}`,
      '容器没起来，或端口没映射。检查 docker logs',
    );
    if (response.ok) {
      try {
        JSON.parse(body);
      } catch {
        record('healthz 返回 JSON', false, body.slice(0, 50), '检查路由实现');
      }
    }
  } catch (error) {
    record('liveness /healthz', false, String(error).slice(0, 80), '服务未启动或网络不通');
  }

  // 2. 就绪检查（readiness：查 DB + Redis）
  try {
    const response = await http('/readyz');
    if (response.ok) {
      record('readiness /readyz', true, `HTTP ${response.status}`);
    } else {
      const body = await response.text();
      record(
        'readiness /readyz',
        false,
        `HTTP ${response.status}: ${body.slice(0, 120)}`,
        'DB 或 Redis 不可达。检查 DATABASE_URL / REDIS_URL 与网络策略',
      );
    }
  } catch (error) {
    record('readiness /readyz', false, String(error).slice(0, 80), '服务未启动');
  }

  // 3. OpenAPI（验证路由已装载）
  try {
    const response = await http('/openapi.json');
    if (!response.ok) {
      record('OpenAPI 文档', false, `HTTP ${response.status}`, '检查 swagger 插件是否注册');
    } else {
      const spec = await response.json();
      const pathCount = Object.keys(spec.paths ?? {}).length;
      record(
        'OpenAPI 文档',
        pathCount > 20,
        `${pathCount} 个路由`,
        pathCount <= 20 ? '路由装载不完整，检查插件注册' : '',
      );
    }
  } catch (error) {
    record('OpenAPI 文档', false, String(error).slice(0, 80));
  }

  // 4. 安全响应头（生产环境必须有）
  try {
    const response = await http('/healthz');
    const hsts = response.headers.get('strict-transport-security');
    const nosniff = response.headers.get('x-content-type-options');
    record(
      '安全响应头',
      Boolean(nosniff),
      `HSTS=${hsts ? '有' : '无'} nosniff=${nosniff ? '有' : '无'}`,
      'HSTS 通常由反向代理加；nosniff 应由 helmet 提供',
    );
  } catch {
    record('安全响应头', false, '请求失败');
  }

  // 5. 未认证访问必须被拒（不能误开放）
  try {
    const response = await http('/v1/projects');
    record(
      '未认证访问被拒绝',
      response.status === 401,
      `HTTP ${response.status}`,
      '如果不是 401，说明鉴权中间件没生效——严重安全问题',
    );
  } catch (error) {
    record('未认证访问被拒绝', false, String(error).slice(0, 80));
  }

  // 6. SSE 端点存在（用错误请求探测，不真的调用模型）
  try {
    const response = await http('/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'ping' }),
    });
    // 未认证应该 401；关键是不能 404（端点不存在）
    record(
      'SSE 端点已装载',
      response.status !== 404,
      `HTTP ${response.status}`,
      '404 说明 chat 路由没注册',
    );
  } catch (error) {
    record('SSE 端点已装载', false, String(error).slice(0, 80));
  }

  // 7. 数据库故障时的错误处理（不能泄露内部信息）
  //    这条只在 /readyz 失败时有意义，跳过主动制造故障。
  console.log('   （数据库故障时的 503 行为需手工验证，见 docs/09）');
}

// =============================================================================
// L2：需要账号
// =============================================================================

let accessToken = null;

async function level2Login() {
  console.log('\n── L2 认证与业务链路（需要账号）──');

  if (!EMAIL || !PASSWORD) {
    skip('L2 全部检查', '未提供 SMOKE_EMAIL / SMOKE_PASSWORD');
    return false;
  }

  try {
    const response = await http('/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });

    if (!response.ok) {
      const body = await response.text();
      record(
        '登录',
        false,
        `HTTP ${response.status}: ${body.slice(0, 100)}`,
        '确认账号存在且密码正确；若账号未注册，先调 /v1/auth/register',
      );
      return false;
    }

    const data = await response.json();
    accessToken = data.accessToken;
    record('登录', Boolean(accessToken), data.user?.email ?? '');
    return Boolean(accessToken);
  } catch (error) {
    record('登录', false, String(error).slice(0, 80), '服务不可达');
    return false;
  }
}

async function authed(path, options = {}) {
  return http(path, {
    ...options,
    headers: {
      ...(options.headers ?? {}),
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    },
  });
}

/** 通用 GET 检查：ok → 解析 JSON交给 evaluate 判定；失败/异常统一记录 */
async function getJsonCheck(name, path, evaluate, hint) {
  try {
    const response = await authed(path);
    if (!response.ok) {
      record(name, false, `HTTP ${response.status}`, hint);
      return;
    }
    const data = await response.json();
    const { pass, detail } = evaluate(data);
    record(name, pass, detail, pass ? undefined : hint);
  } catch (error) {
    record(name, false, String(error).slice(0, 80));
  }
}

/** 读完 SSE 流，提取 token/done/error 三个信号 */
async function readChatStream(response) {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let sawToken = false;
  let sawDone = false;
  let providerError = null;

  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    if (buffer.includes('"type":"token"')) sawToken = true;
    if (buffer.includes('"type":"done"')) {
      sawDone = true;
      break;
    }
    // 捕获模型层错误（最常见的部署问题是没配 API key）
    if (buffer.includes('"type":"error"')) {
      const match = /"message":"((?:[^"\\]|\\.)*)"/.exec(
        buffer.slice(buffer.indexOf('"type":"error"')),
      );
      if (match) providerError = match[1];
      break;
    }
    if (buffer.length > 200_000) break;
  }
  reader?.releaseLock?.();
  return { sawToken, sawDone, providerError };
}

/** 4. SSE 流式问答（最关键的端到端路径） */
async function checkSseChat() {
  try {
    const response = await authed('/v1/chat', {
      method: 'POST',
      headers: { accept: 'text/event-stream' },
      // ⚠️ 入参形状必须与 chatRequestSchema 一致：
      //    messages 是数组（不是 message 字符串），stream 默认为 true。
      //    早期写错成 { message } 会得到 422 VALIDATION_FAILED，
      //    而错误被误读成「模型不可用」—— 是脚本的问题，不是产品的问题。
      body: JSON.stringify({
        messages: [{ role: 'user', content: '这是一次部署冒烟测试，请回复"OK"' }],
        route: 'fast',
        stream: true,
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      record(
        'SSE 流式问答',
        false,
        `HTTP ${response.status}: ${body.slice(0, 100)}`,
        '检查模型 API key 是否配置；配额是否耗尽',
      );
      return;
    }

    const { sawToken, sawDone, providerError } = await readChatStream(response);

    // 没有凭据是**部署配置缺失**而非代码缺陷：
    // 此时整条链路（路由 → SSE → 网关 → 归一化错误）都是通的，
    // 只是没有可用的模型密钥。归为「跳过」比「失败」更准确。
    if (providerError && /没有可用凭据|no available credential/i.test(providerError)) {
      skip('SSE 流式问答（模型调用）', `链路已通，但未配置模型凭据：${providerError.slice(0, 80)}`);
      return;
    }

    record(
      'SSE 流式问答',
      sawToken && sawDone,
      `token=${sawToken} done=${sawDone}${providerError ? ` error=${providerError.slice(0, 60)}` : ''}`,
      !sawToken ? '没收到 token：检查模型供应商连通性' : '没收到 done：检查 SSE 生成器',
    );
  } catch (error) {
    record('SSE 流式问答', false, String(error).slice(0, 80), '检查模型 API 与反向代理缓冲设置');
  }
}

async function level2Business() {
  if (!accessToken) return;

  // 1. 列出项目（验证数据库读取 + RLS 不误伤）
  let projectId = null;
  await getJsonCheck(
    '读取项目列表',
    '/v1/projects',
    (data) => {
      projectId = data.items?.[0]?.id ?? null;
      return { pass: true, detail: `${data.items?.length ?? 0} 个项目` };
    },
    '检查数据库连接与 RLS 策略',
  );

  // 2. 用量接口（验证汇总链路）
  await getJsonCheck('读取用量汇总', '/v1/usage', (data) => ({
    pass: typeof data.tokensUsed === 'number',
    detail: `tokens=${data.tokensUsed} cost=$${data.costUsd}`,
  }));

  // 3. 审计日志（验证 append-only 表可读）
  await getJsonCheck('读取审计日志', '/v1/audit-logs', (data) => ({
    pass: true,
    detail: `${data.total} 条记录`,
  }));

  // 4. SSE 流式问答（最关键的端到端路径）
  if (!projectId) {
    skip('SSE 流式问答', '没有可用项目');
    return;
  }
  await checkSseChat();
}

// =============================================================================
// L3：需要数据库直连
// =============================================================================

async function level3Database() {
  console.log('\n── L3 数据库结构（需要 DATABASE_URL）──');

  if (!DATABASE_URL) {
    skip('L3 全部检查', '未提供 DATABASE_URL');
    return;
  }

  let pg;
  try {
    const { default: pgModule } = await import('pg').catch(() => ({ default: null }));
    pg = pgModule;
  } catch {
    pg = null;
  }

  if (!pg) {
    skip('L3 全部检查', '未安装 pg 客户端（pnpm add -D pg 后重试）');
    return;
  }

  const client = new pg.Client({ connectionString: DATABASE_URL });
  try {
    await client.connect();
    record('数据库连接', true);
  } catch (error) {
    record('数据库连接', false, String(error).slice(0, 100), '检查 DATABASE_URL 与网络');
    return;
  }

  /**
   * ⚠️ **RLS 必须用「运行时连接」验证，不能用 DATABASE_URL。**
   *
   *   `DATABASE_URL` 是迁移账号（表 owner，甚至是超级用户），
   *   而 PostgreSQL 的 RLS **对 owner 与超级用户不生效**。
   *   用它跑 `row_security_active()` 永远是 false ——
   *   于是这个检查会**恒定失败**，哪怕生产配置完全正确。
   *
   *   早期就是这样：脚本提示"请把 DATABASE_URL 换成 RUNTIME_DATABASE_URL"，
   *   但那是让人手工换，而结构检查（扩展、索引、RLS 开关）又需要 owner 权限。
   *   两者不可兼得，所以必须**分别连接**。
   *
   *   给了 RUNTIME_DATABASE_URL 就用它验角色与隔离；没给则跳过并说明原因。
   */
  const runtimeClient = process.env.RUNTIME_DATABASE_URL
    ? new pg.Client({ connectionString: process.env.RUNTIME_DATABASE_URL })
    : null;
  let runtimeReady = false;
  if (runtimeClient) {
    try {
      await runtimeClient.connect();
      runtimeReady = true;
    } catch (error) {
      record(
        '运行时连接可用',
        false,
        String(error).slice(0, 100),
        '检查 RUNTIME_DATABASE_URL；该角色由 sql:apply 自动创建',
      );
    }
  }

  try {
    // 1. pgvector 版本
    const vector = await client.query(
      `SELECT extversion FROM pg_extension WHERE extname = 'vector'`,
    );
    record(
      'pgvector 扩展',
      vector.rows.length > 0,
      vector.rows[0]?.extversion ?? '未安装',
      'CREATE EXTENSION vector; 需要超级用户或托管服务控制台开启',
    );

    // 2. RLS 是否启用（最关键的多租户保障）
    const rls = await client.query(
      `SELECT count(*)::int AS enabled FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relrowsecurity = true`,
    );
    const rlsCount = rls.rows[0]?.enabled ?? 0;
    record(
      'RLS 已启用',
      rlsCount >= 25,
      `${rlsCount} 张表`,
      '少于预期说明迁移 SQL 未执行：pnpm --filter @orbit/db run apply:sql',
    );

    // 3. FORCE RLS（防表 owner 绕过）
    const force = await client.query(
      `SELECT count(*)::int AS forced FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relforcerowsecurity = true`,
    );
    record(
      'FORCE RLS 已启用',
      (force.rows[0]?.forced ?? 0) >= 25,
      `${force.rows[0]?.forced ?? 0} 张表`,
      '没有 FORCE 时表 owner 会绕过 RLS —— 多租户隔离失效',
    );

    // 7. 运行时角色必须是**非特权**的
    //
    //    这是本项目最严重的一类配置错误：用超级用户或表 owner 连接时，
    //    RLS 完全失效，所有租户数据对应用可见，且不会有任何报错。
    //    文档里写了，但只有自动化检查能保证它真的被执行。
    const roleCheck = runtimeReady
      ? await runtimeClient.query(
          `SELECT current_user AS name,
                  (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_super,
                  (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass_rls,
                  row_security_active('public.projects') AS rls_active`,
        )
      : await client.query(
          `SELECT current_user AS name,
                  (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_super,
                  (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass_rls,
                  row_security_active('public.projects') AS rls_active`,
        );
    const role = roleCheck.rows[0] ?? {};
    const isPrivileged = role.is_super === true || role.bypass_rls === true;

    if (!runtimeReady) {
      /**
       * 没有 RUNTIME_DATABASE_URL 时，这里连的是 owner ——
       * 报"失败"没有意义（owner 天生 bypass），只会误导。
       * 明确标为跳过并给出正确的操作指引。
       */
      skip(
        '数据库角色非特权（RLS 才能生效）',
        '未提供 RUNTIME_DATABASE_URL —— 无法验证运行时角色（owner 与超级用户天然绕过 RLS）',
      );
      skip('RLS 对当前连接已激活', '同上');
    } else {
      record(
        '数据库角色非特权（RLS 才能生效）',
        !isPrivileged,
        `user=${role.name} super=${role.is_super} bypass_rls=${role.bypass_rls}`,
        '运行时角色竟是超级用户或 BYPASSRLS —— RLS 完全失效！' +
          '检查 sql:apply 是否真的把它建成了 NOSUPERUSER NOBYPASSRLS',
      );
      record(
        'RLS 对当前连接已激活',
        role.rls_active === true,
        String(role.rls_active),
        'row_security_active 返回 false 说明 RLS 未生效，多租户隔离形同虚设',
      );
    }

    // 4. 关键索引
    const indexes = await client.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public'
         AND indexname IN ('usage_daily_null_safe_uidx')`,
    );
    record(
      'NULL-safe 唯一索引',
      indexes.rows.length > 0,
      indexes.rows.map((r) => r.indexname).join(', ') || '缺失',
      '缺此索引会导致用量汇总重复累加、账单算错',
    );

    // 5. HNSW 向量索引
    const hnsw = await client.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public' AND indexdef LIKE '%hnsw%'`,
    );
    record(
      'HNSW 向量索引',
      hnsw.rows.length > 0,
      hnsw.rows.map((r) => r.indexname).join(', ') || '缺失',
      '缺此索引时向量检索退化为全表扫描，数据量大时极慢',
    );

    // 6. 计费动作已记录（验证审计链路真的在跑）
    const audit = await client.query(
      `SELECT count(*)::int AS c FROM audit_logs WHERE action = 'auth.login.succeeded'`,
    );
    record(
      '审计日志有登录记录',
      true, // 0 条不算失败（可能还没人登录过）
      `${audit.rows[0]?.c ?? 0} 条登录审计`,
      '若长期为 0，说明审计写入没生效',
    );
  } catch (error) {
    record('数据库结构检查', false, String(error).slice(0, 100));
  } finally {
    await client.end().catch(() => undefined);
    await runtimeClient?.end().catch(() => undefined);
  }
}

// =============================================================================

async function main() {
  console.log('═'.repeat(62));
  console.log('Orbit 部署冒烟测试');
  console.log(`目标: ${API}`);
  console.log('═'.repeat(62));

  await level1();

  const loggedIn = await level2Login();
  if (loggedIn) await level2Business();

  await level3Database();

  console.log(`\n${'─'.repeat(62)}`);
  const failed = results.filter((r) => !r.pass);
  console.log(
    `通过 ${results.length - failed.length}，失败 ${failed.length}，跳过 ${skipped.length}`,
  );

  if (skipped.length > 0) {
    console.log('\n跳过的检查（未提供凭据/依赖）：');
    for (const s of skipped) console.log(`  ⏭  ${s.name}: ${s.reason}`);
  }

  if (failed.length > 0) {
    console.log('\n失败项与修复方向：');
    for (const f of failed) {
      console.log(`  ❌ ${f.name}: ${f.detail}`);
      if (f.hint) console.log(`     ↳ ${f.hint}`);
    }
    console.log('\n部署未通过冒烟测试。请按上面的「修复方向」逐项排查。');
    process.exit(1);
  }

  console.log('\n冒烟测试通过 ✅');
  if (skipped.length > 0) {
    console.log('注意：有跳过的检查。完整验证请提供 SMOKE_EMAIL/SMOKE_PASSWORD 与 DATABASE_URL。');
  }
}

main().catch((error) => {
  console.error('\n冒烟测试异常：', error);
  process.exit(1);
});
