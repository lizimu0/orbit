import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 第十四轮"剩余 6 项"的修复回归。
 *
 * 这一批都是**报告点明、我核实属实**的问题，且都属于
 * "能绕过限制"或"承诺没兑现"类 —— 不是算错数，而是防线缺失。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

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

describe('SSRF：HTTP 工具必须把连接钉在已校验的 IP 上', () => {
  const tool = read('apps/worker/src/processors/http-tool.ts');
  const code = stripComments(tool);

  it('存在 pinnedLookup，且请求走它', () => {
    /**
     * 改回去会怎样：`vetUrl()` 解析域名 → 判定安全 →
     * 随后 `fetch(url)` **再解析一次**。两次之间 DNS 可以改答案：
     *
     *   t0  vetUrl('evil.com') → 1.2.3.4（公网，放行）
     *   t1  DNS 改指向 169.254.169.254
     *   t2  fetch('evil.com')  → 云元数据服务  ← 检查被绕过
     *
     * Webhook 投递早就是这么做的（`webhook-deliver.ts` 的 pinned lookup），
     * 只有工具这条一直没跟上。
     */
    expect(code).toMatch(/function pinnedLookup\(/);
    expect(code).toMatch(/lookup: pinnedLookup\(/);
    expect(code).toMatch(/function requestPinned\(/);
  });

  it('生产路径不用裸 fetch（只有测试注入才走 fetchImpl）', () => {
    /**
     * ⚠️ 这里有个曾经差点犯的错：
     *   `options.fetchImpl ?? fetch` 让**生产环境也总有值**，
     *   于是三元判断永远成立、pinned 分支永远不执行 —— 修复形同虚设。
     *   必须显式判 `options.fetchImpl !== undefined`。
     */
    expect(code).toMatch(/const injectedFetch = options\.fetchImpl;/);
    expect(code).toMatch(/injectedFetch\s*\?/);
    // 不能再用 `?? fetch` 这种"永远有默认值"的写法
    expect(code).not.toMatch(/options\.fetchImpl \?\? fetch/);
  });

  it('每一跳只钉自己的 IP（不与历史累加混淆）', () => {
    // resolvedIps 是审计用的累加数组，拿它 lookup 会把上一跳的 IP 也塞进来
    expect(code).toMatch(/hopResolvedIps\s*[:=]\s*vetted\.resolvedIps/);
    expect(code).toMatch(/hopResolvedIps = nextVetted\.resolvedIps/);
  });
});

describe('席位：并发接受邀请不能超卖', () => {
  const routes = read('apps/api/src/modules/members/invitation-routes.ts');
  const code = stripComments(routes);

  it('锁租户行而不只是邀请行', () => {
    /**
     * `FOR UPDATE` 锁邀请行只能串行化"同一张邀请的重复提交"。
     * 两张**不同**邀请并发接受时，各自都看到"还有一个空位"→ 都写入 → 超卖。
     *
     * 锁租户行后，同一租户的所有接受请求串行化。
     */
    expect(code).toMatch(/SELECT id FROM tenants WHERE id = \$\{invitation\.tenantId\} FOR UPDATE/);
  });

  it('席位校验在锁之内、事务之内', () => {
    const tenantLockIdx = code.indexOf('SELECT id FROM tenants WHERE id =');
    const quotaIdx = code.indexOf("assertResourceQuota(invitation.tenantId, 'seats', 1");
    expect(tenantLockIdx).toBeGreaterThan(0);
    expect(quotaIdx).toBeGreaterThan(tenantLockIdx);
    // 传 tx：复用同一事务，读到锁内的一致快照
    expect(code).toMatch(
      /assertResourceQuota\(invitation\.tenantId, 'seats', 1, new Date\(\), tx\)/,
    );
  });

  it('assertResourceQuota 与 getUsageSnapshot 都支持传入 tx', () => {
    const quota = read('apps/api/src/lib/quota.ts');
    expect(quota).toMatch(/export async function assertResourceQuota\([\s\S]*?tx\?: TenantTx/);
    expect(quota).toMatch(/export async function getUsageSnapshot\([\s\S]*?tx\?: TenantTx/);
  });
});

describe('文档入库：必须同时受 token 额度约束', () => {
  const routes = read('apps/api/src/modules/documents/routes.ts');

  it('上传时调用 assertQuota（不只是 kbBytes）', () => {
    /**
     * 改回去会怎样：只查存储容量、不查 token 额度。
     * 对话已经被 402 拦住（token 用完），上传仍能继续调用嵌入接口 ——
     * 用户可以通过"上传文档"无限消耗平台的 embedding 成本。
     */
    expect(routes).toMatch(/await holdQuota\(tenantId, estimatedEmbeddingTokens\)/);
    expect(routes).toMatch(/import \{ holdQuota \} from '\.\.\/\.\.\/lib\/quota-hold\.js'/);
  });
});

describe('配额：FAILED 文档仍占容量', () => {
  const quota = read('apps/api/src/lib/quota.ts');

  it('kbBytes 统计不再排除 FAILED', () => {
    /**
     * 改回去会怎样：`status: { not: 'FAILED' }` 让失败文档不计入额度，
     * 但**文件还在对象存储里**。可被利用：故意传一个必失败的文件
     * （超大/异常格式）→ 入库失败 → 额度回落 → 无限上传。
     */
    const kbAggIdx = quota.indexOf('tx.document.aggregate({');
    expect(kbAggIdx).toBeGreaterThan(0);
    const block = quota.slice(kbAggIdx, kbAggIdx + 300);
    expect(block).not.toMatch(/status: \{ not: 'FAILED' \}/);
  });
});

describe('安全：注册不泄露邮箱是否已存在', () => {
  const service = read('apps/api/src/modules/auth/service.ts');

  it('命中已存在邮箱时也执行一次 hashPassword（消除时间侧信道）', () => {
    /**
     * 改回去会怎样：已存在分支**直接 return**，比正常注册快几百毫秒。
     * 枚举者不需要看响应内容，只看耗时就能判断邮箱是否注册过。
     */
    const existingIdx = service.indexOf('if (existing) {');
    expect(existingIdx).toBeGreaterThan(0);
    const before = service.slice(Math.max(0, existingIdx - 400), existingIdx);
    // 哈希必须发生在 if (existing) 之前
    expect(before).toMatch(/const passwordHash = await hashPassword\(input\.password\)/);
  });

  it('文案不暗示"已注册、去登录"这种只有存在才会出现的指引', () => {
    // 只查代码，不查注释 —— 注释里必然引用旧文案做说明
    const code = stripComments(service);
    expect(code).not.toMatch(/该邮箱已注册，请直接登录/);
    expect(code).toMatch(/该邮箱无法用于注册/);
  });

  it('冲突写入日志，便于运营侧发现枚举行为', () => {
    expect(service).toMatch(/注册请求命中已存在邮箱（可能为账号枚举）/);
  });
});

describe('套餐：审计导出必须校验套餐档位', () => {
  const routes = read('apps/api/src/modules/audit/routes.ts');
  const quota = read('apps/api/src/lib/quota.ts');

  it('planAllows 不再是零调用方', () => {
    /**
     * `planAllows` 早就实现了，但**全仓库零调用方** ——
     * "审计导出只给 TEAM 以上"这个定价承诺从未被执行。
     */
    expect(quota).toMatch(/export async function assertPlanFeature\(/);
    expect(routes).toMatch(/await assertPlanFeature\(tenantId, 'auditExport'\)/);
  });

  it('套餐与角色是两个独立维度，导出两者都要过', () => {
    // 角色：谁能看审计；套餐：租户买没买导出能力
    expect(routes).toMatch(/requireRole\('OWNER', 'ADMIN'\)/);
    expect(routes).toMatch(/assertPlanFeature\(tenantId, 'auditExport'\)/);
  });
});
