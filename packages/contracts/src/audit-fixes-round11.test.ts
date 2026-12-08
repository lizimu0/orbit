import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 第十一轮审查的 11 项修复回归测试。
 *
 * 全部是**源码级断言** —— 这些缺陷都不是"某个函数算错了"，
 * 而是"某处少了一个条件 / 少了一次入队 / 少了一个 try"。
 * 行为级测试很难覆盖（要构造并发、RLS 角色、真实队列），
 * 源码断言能可靠地防止它们被改回去。
 *
 * 每条的注释里都写了「改回去会怎样」。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

/** 去掉 SQL / TS 的注释行，避免注释里的示例代码干扰断言 */
function stripComments(source: string): string {
  return source
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      return (
        !t.startsWith('--') && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
      );
    })
    .join('\n');
}

describe('P1-1: 账单去重不能作废已支付的账单', () => {
  const sql = read('packages/db/prisma/sql/09_invoice_partial_unique.sql');
  const body = stripComments(sql);

  it('作废重复项时必须排除已收款的', () => {
    /**
     * 改回去会怎样：`apply-sql.ts` **每次部署**都重放这个脚本。
     * 无条件 UPDATE ... SET status='VOID' 会在每次部署时
     * 把已收款的账单作废 —— 客户付了钱、账单显示 VOID。
     */
    expect(body).toMatch(/AND i\.status <> 'PAID'/);
    expect(body).toMatch(/AND i\.paid_at IS NULL/);
    expect(body).toMatch(/AND i\.provider_ref IS NULL/);
  });

  it('排序时已收款的优先保留', () => {
    expect(body).toMatch(
      /\(status = 'PAID' OR paid_at IS NOT NULL OR provider_ref IS NOT NULL\) DESC/,
    );
  });

  it('同周期多张已收款账单 → 拒绝自动处理并报错', () => {
    // 宁可部署失败让人看到，也不要静默把两笔收款之一作废
    expect(body).toMatch(/RAISE EXCEPTION/);
    expect(body).toMatch(/拒绝自动作废/);
  });
});

describe('P1-2: 超额计费必须排除 BYO 用量', () => {
  const billing = read('packages/db/src/billing-invoice.ts');

  it('超额用 platformTokens，不用 totalTokens', () => {
    /**
     * 改回去会怎样：BYO 客户的模型费已直接付给供应商，
     * 平台再按 token 收超额费 = 重复收费。
     */
    expect(billing).toMatch(/usage\.platformTokens > contractTokenLimit/);
    expect(billing).not.toMatch(/usage\.totalTokens > contractTokenLimit/);
    // 第十二轮把 `planTokenLimit` 换成了合并合同额度的 `contractTokenLimit`，
    // 但"必须用平台侧 token"这条约束不变 —— 两种变量名都不该配 totalTokens
    expect(billing).not.toMatch(/usage\.totalTokens > planTokenLimit/);
  });

  it('platformTokens 只统计 credentialSource === PLATFORM', () => {
    expect(billing).toMatch(/row\.credentialSource === 'PLATFORM'/);
    expect(billing).toMatch(/const platformTokens = sumTokens\(true\)/);
  });

  it('totalTokens 仍然保留（配额口径不受影响）', () => {
    // 配额按总量算是有意的：BYO 请求平台仍要付出调度/检索成本
    expect(billing).toMatch(/const totalTokens = sumTokens\(false\)/);
  });
});

describe('P1-3: Agent 运行不能永久停在 RUNNING', () => {
  const worker = read('apps/worker/src/processors/agent-run.ts');

  it('executeGraph 被 try/catch 包裹，失败时 failRun', () => {
    /**
     * 改回去会怎样：认领那一步已提交 status=RUNNING。
     * 之后任何未捕获异常都会让 run **永远停在 RUNNING**：
     * 前端一直转圈、用量丢失、没有任何机制会再碰它。
     */
    expect(worker).toMatch(/try \{\s*result = await executeGraph\(/);
    expect(worker).toMatch(/EXECUTION_CRASHED/);
  });

  it('落库阶段也有兜底', () => {
    expect(worker).toMatch(/PERSIST_FAILED/);
  });
});

describe('P1-4: chat 计费不能另开数据库连接', () => {
  const chat = read('apps/api/src/modules/chat/service.ts');

  it('价格解析器接受并传递 tx', () => {
    /**
     * 改回去会怎样：lookupPrice 在没有 tx 时走 withBypass，
     * 在**已打开的事务里再开一个事务**，占第二条连接。
     * 并发对话打满连接池 → P2028 死锁 → 回答与计费双双静默丢失。
     */
    expect(chat).toMatch(
      /async \(provider, model, occurredAt, tx\) =>\s*lookupPrice\(provider, model, occurredAt, tx\)/,
    );
  });

  it('两处调用点都传了 tx', () => {
    expect(chat).toMatch(
      /getPriceResolver\(\)\(params\.provider, params\.model, new Date\(\), tx\)/g,
    );
  });
});

describe('P1-5: 刷新令牌抢占失败不能撤销整族', () => {
  const service = read('apps/api/src/modules/auth/service.ts');

  it('抢占失败分支里不再 revokeFamily', () => {
    /**
     * 改回去会怎样：两次并发刷新（前端重复提交、SSR+客户端各刷一次）
     * 时，失败的那条会把**赢家刚建好的新会话**也撤销掉，
     * 用户刚刷新就被踢下线，而错误信息还说是"竞态"。
     */
    /**
     * 第十二轮把这个分支收进了 `$transaction` 并改成 `return null`，
     * 但语义不变：**抢占失败不能撤销整族**。
     * 这里只断言"该分支没有 revokeFamily"，不绑定具体写法。
     */
    const idx = service.indexOf('if (claimed.count !== 1)');
    expect(idx, '抢占失败分支必须存在').toBeGreaterThan(0);
    const block = stripComments(service.slice(idx, idx + 1200));
    expect(block).not.toMatch(/revokeFamily/);
    // 失败信号：要么直接抛 refresh_race，要么返回 null 由外层抛
    expect(service.slice(idx, idx + 1200)).toMatch(/return null|refresh_race/);
  });

  it('真正的重放仍会撤销整族（revokedAt 非空那条）', () => {
    const idx = service.indexOf('refresh_revoked');
    expect(idx).toBeGreaterThan(0);
    const before = service.slice(Math.max(0, idx - 300), idx);
    expect(before).toMatch(/revokeFamily\(session\.familyId\)/);
  });
});

describe('P2-1: 向量失败后不能在事务内重试', () => {
  const retriever = read('packages/rag/src/db-retriever.ts');
  const types = read('packages/rag/src/retriever.ts');
  const chat = read('apps/api/src/modules/chat/service.ts');

  it('有 skipVectorOnMissingQueryVector 开关（现在是判别联合的一支）', () => {
    /**
     * 改回去会怎样：调用方在事务外算向量失败 → 不传 queryVector
     * → retriever 在**事务内**再调 embedQuery（外部 HTTP）
     * → 占着连接 60s、撞 15s 事务超时、日志里两条一样的错误。
     *
     * 第十三轮把两个可选字段升级成判别联合 `VectorInput`：
     * "三个都不声明"现在是**编译错误**，比源码断言更早拦住。
     */
    expect(types).toMatch(/export type VectorInput =/);
    expect(types).toMatch(/skipVectorOnMissingQueryVector: true;/);
    expect(types).toMatch(/computeVectorInsideTransaction: true;/);
    // 交叉类型保证必须选一支
    expect(types).toMatch(/export type RetrieveOptions = RetrieveOptionsBase & VectorInput/);
    expect(retriever).toMatch(
      /const skipVector = options\.skipVectorOnMissingQueryVector === true/,
    );
  });

  it('chat 显式二选一（向量 / 跳过）', () => {
    expect(chat).toMatch(/\.\.\.\(queryVector\s*\?\s*\{ queryVector \}/);
    expect(chat).toMatch(/skipVectorOnMissingQueryVector: true as const/);
  });
});

describe('P2-2: 查询向量不能按零成本伪装成已定价', () => {
  const chat = read('apps/api/src/modules/chat/service.ts');
  const gateway = read('packages/llm/src/gateway.ts');
  const pricing = read('packages/llm/src/pricing.ts');

  it('priced 来自真实定价判断，不是硬编码 true', () => {
    /**
     * 改回去会怎样：价格表没配 embedding 模型时 costUsd 也是 0，
     * 硬编码 priced: true 会让看板显示"这个月没花钱"，
     * 而平台实际在垫付 —— 且数据自己声称"已定价"，无从排查。
     */
    expect(chat).toMatch(/priced: params\.embeddingUsage\.priced === true/);
    expect(chat).not.toMatch(/costUsd,\s*priced: true,\s*\}/);
  });

  it('网关用 embeddingPricingVerdict 把成本与定价绑成一个结论', () => {
    /**
     * 第十三轮升级：不再是"分别算 costUsd 和 priced"，
     * 而是由 `embeddingPricingVerdict` 产生一个 branded 结论，
     * 调用方**无法只取成本而丢掉定价标记**。
     */
    expect(gateway).toMatch(/const verdict = embeddingPricingVerdict\(/);
    expect(gateway).toMatch(/const costUsd = verdict\.costUsd/);
    const returned = /return \{\s*\.\.\.result,([^}]*)\}/.exec(gateway)?.[1] ?? '';
    expect(returned).toMatch(/\bcostUsd\s*(,|$)/);
    expect(returned).toMatch(/\bpriced:\s*verdict\.priced\b/);
    expect(gateway).toMatch(/embeddingPricingVerdict,/);
  });

  it('isEmbeddingPriced 只在真有 rate 时返回 true', () => {
    expect(pricing).toMatch(/export function isEmbeddingPriced/);
    expect(pricing).toMatch(/typeof pricing\.embeddingPerMtok === 'number'/);
  });

  it('PricingVerdict 是 branded 类型，无法用字面量伪造', () => {
    /**
     * `unique symbol` 品牌：`{ priced: true, costUsd: 0 }` 这种字面量
     * 不满足 `PricingVerdict`，必须走工厂函数 —— 而工厂函数要求传真实 pricing。
     * 于是"忘了算定价"从运行时缺陷变成编译错误。
     */
    expect(pricing).toMatch(/const PRICING_VERDICT: unique symbol = Symbol\(/);
    /**
     * ⚠️ 品牌字段必须是**必需**属性。
     *
     *   写成 `?:` 时字面量可以省略它，品牌完全失效 ——
     *   这一条是被 `@ts-expect-error` 的 "Unused directive" 抓出来的：
     *   `{ priced: true, costUsd: 0 }` 本该编译失败却通过了。
     */
    expect(pricing).toMatch(/readonly \[PRICING_VERDICT\]: true;/);
    expect(pricing).not.toMatch(/readonly \[PRICING_VERDICT\]\?: true/);
    expect(pricing).toMatch(/export function embeddingPricingVerdict\(/);
    expect(pricing).toMatch(/export function completionPricingVerdict\(/);
  });
});

describe('P2-3: 审批终态的 Webhook 必须投递', () => {
  const routes = read('apps/api/src/modules/agents/approval-routes.ts');

  it('两处 broadcastEvent 都保留了返回值', () => {
    /**
     * 改回去会怎样：broadcastEvent 只写 webhook_delivery(PENDING)、不投递。
     * 丢弃返回值 → 订阅 run.succeeded / run.failed 的外部系统
     * 永远收不到通知，而数据库里"看起来已经发了"。
     */
    expect(routes).toMatch(/const rejectedBroadcast = await broadcastEvent/);
    expect(routes).toMatch(/const succeededBroadcast = await broadcastEvent/);
  });

  it('事务外通过 enqueueAll 入队 WEBHOOK_DELIVER', () => {
    /**
     * 第十三轮起 `broadcastEvent` 返回的 `pending` **只能消费、不能读 id**，
     * 所以入队从 "for 循环遍历数组" 变成 "调一次 enqueueAll"。
     * 语义不变：必须在事务提交后入队，且带上 wh_ jobId。
     */
    expect(routes).toMatch(/pending\.enqueueAll\(/);
    expect(routes).toMatch(/QUEUE_NAMES\.WEBHOOK_DELIVER/);
    expect(routes).toMatch(/jobId: `wh_\$\{deliveryId\}`/);
  });

  it('入队失败逐条记录（不中断整批）', () => {
    // enqueueAll 内部已隔离单条失败，调用方只负责把 failed 记下来
    expect(routes).toMatch(/for \(const item of failed\)/);
    expect(routes).toMatch(/需人工补投/);
  });
});

describe('P2-4: 审计回填不能移除租户可见的停用记录', () => {
  const sql = read('packages/db/prisma/sql/08_backfill_platform_audit.sql');
  const body = stripComments(sql);

  it('停用/恢复记录保留在租户可见的 audit_logs', () => {
    /**
     * 改回去会怎样：租户看不到"我为什么被停用"，
     * 而且 target_tenant_id 被置空后平台侧也失去了归属。
     */
    expect(body).toMatch(
      /AND "action" NOT IN \('platform\.tenant\.suspended', 'platform\.tenant\.restored'\)/,
    );
  });

  it('针对单租户的处置要回填 target_tenant_id', () => {
    expect(body).toMatch(/THEN a\."tenant_id"/);
  });
});

describe('P2-5: 登录失败审计要能通过 RLS', () => {
  const routes = read('apps/api/src/modules/auth/routes.ts');

  it('平台审计写入包在 withBypass 里', () => {
    /**
     * 改回去会怎样：platform_audit_logs 的 INSERT 策略只允许 bypass。
     * 裸 create 会被拒绝 → 异常被空 catch 吞掉 →
     * 生产环境所有"无租户的登录失败"审计**静默丢失**。
     * 本地开发看不到（owner 是超级用户，RLS 不生效）。
     */
    const idx = routes.indexOf("action: 'auth.login.failed'");
    expect(idx).toBeGreaterThan(0);
    const before = routes.slice(Math.max(0, idx - 800), idx);
    expect(before).toMatch(/withBypass/);
  });
});

describe('P2-6: 过时请求的失败不能清掉最新结果', () => {
  const hook = read('apps/web/src/lib/hooks/use-latest-request.ts');

  it('过时请求的异常被吞掉返回 null', () => {
    /**
     * 改回去会怎样：调用方 `catch { setData([]) }` 会把最新请求
     * 刚拿到的结果清空并弹错误 —— 用户看到"切换筛选后界面突然变空"。
     */
    expect(hook).toMatch(/catch \(error\) \{/);
    expect(hook).toMatch(/if \(mySeq !== seqRef\.current\) return null/);
    expect(hook).toMatch(/throw error/);
  });
});
