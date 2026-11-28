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
 * 不变量：`broadcastEvent()` 的 `deliveryIds` 必须带出事务并入队。
 *
 * ── 为什么 ──
 *
 *   `broadcastEvent` **只写 `webhook_delivery`（status=PENDING），不负责投递**。
 *   调用方必须把 `deliveryIds` 在事务提交后逐个入队，否则那条 delivery
 *   永远停在 PENDING —— 外部系统收不到通知，而数据库里"看起来已经发了"，
 *   比完全不写还难排查。
 *
 *   第十二轮发现审批路径两处都丢弃了返回值。这类"返回值必须被用"
 *   的约束没法靠类型系统表达（Promise 被 await 但不接收完全合法）。
 */
export const broadcastResultMustBeUsed: Invariant = {
  name: 'broadcastEvent() 的返回值必须被使用',
  why:
    'broadcastEvent 只写 PENDING 记录、不投递；丢弃 deliveryIds 会让 webhook 永远不发出，' +
    '而库里留着记录看起来"已发送"，是最难排查的一类故障',
  files: BROADCAST_CALLERS,
  check(file, source): Violation[] {
    const out: Violation[] = [];
    for (const m of findMatches(source, /broadcastEvent\s*\(/)) {
      // 取调用所在的"语句前缀"：从上一个分号/换行起到调用点
      const stmtStart = Math.max(
        source.lastIndexOf(';', m.index),
        source.lastIndexOf('\n', m.index - 1),
      );
      const prefix = source.slice(stmtStart + 1, m.index);
      /**
       * 允许的形态：
       *   const x = await broadcastEvent(...)
       *   return (await broadcastEvent(...)).deliveryIds
       *   const { deliveryIds } = await broadcastEvent(...)
       * 都以"赋值/返回"开头；裸 `await broadcastEvent(...)` 是违规。
       */
      const takesResult = /=\s*(await\s+)?$|return\s*\(?\s*(await\s+)?$|\(\s*(await\s+)?$/.test(
        prefix,
      );
      if (takesResult) continue;

      // 再确认后续是否真用到了 deliveryIds（跨行 return 的情况已由上面的 return 覆盖）
      const after = source.slice(m.index, m.index + 1200);
      if (/\)\s*\.deliveryIds|\)\.deliveryIds/.test(after)) continue;

      out.push({
        file,
        line: m.line,
        snippet: lineAt(source, m.line),
        reason: '返回值未被接收 → deliveryIds 不会入队，webhook 永远停在 PENDING',
      });
    }
    return out;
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
