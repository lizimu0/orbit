import { findMatches, type Invariant, lineAt, type Violation } from './framework.js';

/**
 * 数据写入类不变量。
 *
 * 这几条的共性是：**写进去的东西看不到 / 发不出去 / 算错钱**，
 * 而且失败时往往静默（异常被吞、记录停在中间态）。
 */

// ---------------------------------------------------------------------------
// 平台审计必须在 bypass 上下文
// ---------------------------------------------------------------------------

const PLATFORM_AUDIT_WRITERS = [
  'apps/api/src/modules/admin/routes.ts',
  'apps/api/src/modules/auth/routes.ts',
];

/**
 * 不变量：写 `platform_audit_logs` 必须在 `withBypass` 里。
 *
 * ── 为什么 ──
 *
 *   该表的 INSERT 策略是 `WITH CHECK (app.bypass_rls = 'on')`。
 *   运行时角色 `orbit_app` 是 NOBYPASSRLS，裸 `create` 会被策略拒绝 ——
 *   而调用点通常包在 `catch {}` 里（审计失败不该影响主流程），
 *   于是**审计静默丢失**。
 *
 *   第十二轮实测过这个边界：
 *     无 bypass → `new row violates row-level security policy`
 *     有 bypass → INSERT 成功
 *
 *   本地开发看不到：`DATABASE_URL` 是表 owner（超级用户），RLS 不生效。
 */
export const platformAuditNeedsBypass: Invariant = {
  name: 'platform_audit_logs 写入必须在 withBypass 内',
  why:
    '该表 INSERT 策略只允许 bypass 上下文；裸写在生产（orbit_app 角色）会被 RLS 拒绝，' +
    '而异常常被 catch 吞掉 → 审计静默丢失，恰好丢失最需要记下的失败登录',
  files: PLATFORM_AUDIT_WRITERS,
  check(file, source): Violation[] {
    const out: Violation[] = [];
    for (const m of findMatches(source, /\bplatformAuditLog\.(create|createMany)\s*\(/)) {
      // 往回找 2000 字符，看是否处在 withBypass 的箭头函数里
      const before = source.slice(Math.max(0, m.index - 2000), m.index);
      /**
       * 判据：出现 `withBypass(async (tx) =>` 或 `withBypass(` 且
       * 之后没有闭合。简单做法是看最近一次 withBypass 之后
       * 是否还有 `);` 把它关掉 —— 这里用"括号未闭合"近似：
       * 取 withBypass 起点到调用点之间的文本，若左括号多于右括号，
       * 说明调用点在它的作用域内。
       */
      const wbIdx = before.lastIndexOf('withBypass');
      let inside = false;
      if (wbIdx >= 0) {
        const segment = before.slice(wbIdx);
        const opens = (segment.match(/\(/g) ?? []).length;
        const closes = (segment.match(/\)/g) ?? []).length;
        inside = opens > closes;
      }
      if (inside) continue;
      out.push({
        file,
        line: m.line,
        snippet: lineAt(source, m.line),
        reason: '不在 withBypass 作用域内（会被 RLS 拒绝）',
      });
    }
    return out;
  },
};

// ---------------------------------------------------------------------------
// broadcastEvent 的返回值必须被使用
// ---------------------------------------------------------------------------

const BROADCAST_CALLERS = [
  'apps/api/src/modules/agents/approval-routes.ts',
  'apps/worker/src/processors/agent-run.ts',
  'apps/worker/src/processors/document-ingest.ts',
];

/**
 * 不变量：`broadcastEvent()` 产生的待投递容器必须被 `enqueueAll()` 消费。
 *
 * ── 为什么类型层不够（这是实测出来的边界）──
 *
 *   第十三轮把返回值改成 `PendingDeliveryIds`：id 藏在闭包里、不可读，
 *   看起来"只能消费"。但实测发现它只挡住了**"完全不用"**：
 *
 *     · `const p = broadcast.pending;` 然后什么都不做
 *        → 靠 `noUnusedLocals` 报「变量未使用」（不是 brand 的功劳）
 *     · `void p;`  → **编译器认为"已使用"**，
 *        若同时删掉不再需要的导入，编译**完全通过**，而投递永远不发生
 *
 *   也就是说 brand 保证的是"**读不到 id**"（所以不可能自己处理），
 *   保证不了"**一定会调 enqueueAll**"。
 *
 *   后者只能靠这条规则。两层各有盲区，合起来才完整：
 *     - 类型：防"拿到却读不到 → 自己瞎处理"
 *     - 源码扫描：防"拿到但一次都没消费"
 *
 * ── 判据 ──
 *
 *   在每个含 `broadcastEvent(` 的文件里，必须出现 `enqueueAll(`。
 *   按**文件**而不是按调用点判：一个文件里两处广播可能合并到一次入队
 *   （审批路径就是把 pending 带出事务后统一处理），
 *   要求"每处调用点各消费一次"会误报。
 */
export const broadcastResultMustBeUsed: Invariant = {
  name: 'broadcastEvent() 的 pending 必须被 enqueueAll 消费',
  why:
    'broadcastEvent 只写 PENDING 记录、不投递；不调 enqueueAll 会让 webhook 永远发不出，' +
    '而库里留着记录看起来"已发送"，是最难排查的一类故障',
  files: BROADCAST_CALLERS,
  check(file, source): Violation[] {
    // 没有广播调用的文件不用管
    if (!/broadcastEvent\s*\(/.test(source)) return [];

    if (/\.enqueueAll\s*\(/.test(source)) return [];

    // 找到第一处调用的行号，报告在那里
    const first = findMatches(source, /broadcastEvent\s*\(/)[0];
    return [
      {
        file,
        line: first?.line ?? 1,
        snippet: first ? lineAt(source, first.line) : 'broadcastEvent(',
        reason:
          '本文件有广播事件但从未调用 enqueueAll —— 投递记录会永远停在 PENDING' +
          '（注意：仅靠类型挡不住 "void pending" 这种写法）',
      },
    ];
  },
};

// ---------------------------------------------------------------------------
// 账单作废必须排除已收款
// ---------------------------------------------------------------------------

/**
 * 不变量：任何 `SET status = 'VOID'` 的 UPDATE 必须带收款保护条件。
 *
 * ── 为什么 ──
 *
 *   `sql:apply` 每次部署都重放全部 SQL。一条无条件的
 *   `UPDATE invoices SET status='VOID' WHERE ...重复...` 会在**每次部署**时
 *   把已经收到钱的账单打成作废：客户付了款、账单显示 VOID、看板少算收入，
 *   且静默发生。
 *
 *   第十一/十二轮各修了一半：先排除已收款，再补"恢复被误作废的"。
 *   这条规则防止将来再有人写一条新的无条件作废。
 */
export const invoiceVoidMustGuardPaid: Invariant = {
  name: '账单作废必须排除已收款',
  why:
    'sql:apply 每次部署都重放；无条件把重复账单置为 VOID 会作废已收款的账单，' +
    '造成账实不符且无告警',
  files: ['packages/db/prisma/sql/09_invoice_partial_unique.sql'],
  check(file, source): Violation[] {
    const out: Violation[] = [];
    for (const m of findMatches(source, /SET\s+status\s*=\s*'VOID'/i)) {
      // 取整条 UPDATE 语句（到分号为止）
      const end = source.indexOf(';', m.index);
      const stmt = source.slice(m.index, end < 0 ? m.index + 2000 : end);
      const guarded =
        stmt.includes("<> 'PAID'") ||
        stmt.includes('paid_at IS NULL') ||
        stmt.includes('provider_ref IS NULL');
      if (guarded) continue;
      out.push({
        file,
        line: m.line,
        snippet: lineAt(source, m.line),
        reason: '作废语句没有排除已收款（status/paid_at/provider_ref）的账单',
      });
    }
    return out;
  },
};

// ---------------------------------------------------------------------------
// 审批响应必须带 approvalSeq
// ---------------------------------------------------------------------------

/**
 * 不变量：审批接口的响应必须回传 `approvalSeq`。
 *
 * ── 为什么 ──
 *
 *   客户端下一次审批要把它作为 `expectedApprovalSeq` 回传，
 *   服务端才能识别"针对上一个审批节点的迟到重试"。
 *   不回传的话客户端只能靠 `run` 详情接口拿 —— 多一次往返，
 *   且容易在"审批完立刻再审批"的流程里用到旧值。
 */
export const approvalResponseMustCarrySeq: Invariant = {
  name: '审批响应必须回传 approvalSeq',
  why:
    '客户端下次审批需要它拼 expectedApprovalSeq；缺失会导致重试被误判，' +
    '上一节点的迟到重试可能放行下一审批节点',
  files: ['apps/api/src/modules/agents/approval-routes.ts'],
  check(file, source): Violation[] {
    const out: Violation[] = [];
    // 响应 schema 必须声明该字段
    const schemaIdx = source.indexOf('approvalResponseSchema');
    if (schemaIdx >= 0) {
      const schemaBody = source.slice(schemaIdx, schemaIdx + 800);
      if (!schemaBody.includes('approvalSeq')) {
        out.push({
          file,
          line: source.slice(0, schemaIdx).split('\n').length,
          snippet: 'const approvalResponseSchema = z.object({',
          reason: '响应 schema 里没有 approvalSeq',
        });
      }
    }
    // 每个 return { ... deduplicated ... } 都必须带 approvalSeq
    for (const m of findMatches(source, /return\s*\{/)) {
      const line = source.slice(0, m.index).split('\n').length;
      // 只看含 deduplicated 的返回（即 handler 的返回值）
      const obj = source.slice(m.index, m.index + 600);
      const closeIdx = obj.indexOf('};');
      const body = closeIdx >= 0 ? obj.slice(0, closeIdx) : obj;
      if (!body.includes('deduplicated')) continue;
      if (body.includes('approvalSeq')) continue;
      out.push({
        file,
        line,
        snippet: lineAt(source, line),
        reason: '审批响应对象里缺少 approvalSeq',
      });
    }
    return out;
  },
};

// ---------------------------------------------------------------------------
// 审批必须校验序号
// ---------------------------------------------------------------------------

/**
 * 不变量：审批接口必须校验 `expectedApprovalSeq`。
 *
 * 只检查"比较了 run.approvalSeq 并抛 409"这两件事同时存在 ——
 * 少了任一件，多审批节点的场景就有被旧请求放行的风险。
 */
export const approvalMustValidateSeq: Invariant = {
  name: '审批接口必须校验 expectedApprovalSeq',
  why:
    '多审批节点时，上一节点的迟到重试从状态上看与当前节点审批完全相同；' +
    '不校验序号会让重试错误放行下一个节点',
  files: ['apps/api/src/modules/agents/approval-routes.ts'],
  check(file, source): Violation[] {
    const out: Violation[] = [];
    const hasCompare = /run\.approvalSeq\s*>=\s*expectedApprovalSeq/.test(source);
    if (!hasCompare) {
      out.push({
        file,
        line: 1,
        snippet: '(missing)',
        reason: '没有比较 run.approvalSeq >= expectedApprovalSeq',
      });
    }
    const hasReject = /APPROVAL_ALREADY_DECIDED/.test(source) && /409/.test(source);
    if (!hasReject) {
      out.push({
        file,
        line: 1,
        snippet: '(missing)',
        reason: '过期审批没有以 409 拒绝（APPROVAL_ALREADY_DECIDED）',
      });
    }
    return out;
  },
};

export const dataWriteInvariants: Invariant[] = [
  platformAuditNeedsBypass,
  broadcastResultMustBeUsed,
  invoiceVoidMustGuardPaid,
  approvalResponseMustCarrySeq,
  approvalMustValidateSeq,
];
