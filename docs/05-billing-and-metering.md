# 计费与计量 — 深度设计

> 计费是 SaaS 里**最不能出错**的模块：少收是直接亏损，多收是客诉加退款。本文记录每个决策背后的取舍。

---

## 1. 三层结构

```
usage_events（事实，append-only，幂等）
      │  小时级 rollup（worker: usage-rollup）
      ▼
usage_daily（汇总，租户 × 项目 × 类型 × 天）
      │  月度结算（worker: billing-run，M4）
      ▼
invoices（账单，出账后不可变）
```

**为什么是三层而不是一层**：

| 方案       | 仪表盘查询                 | 配额校验        | 出账                   | 问题                      |
| ---------- | -------------------------- | --------------- | ---------------------- | ------------------------- |
| 只查事实表 | 扫百万行，随数据量线性变慢 | 每次 SUM 百万行 | 慢但可接受             | ❌ 仪表盘会成为最慢的接口 |
| 只查汇总表 | 快                         | 快              | 汇总丢失明细，无法对账 | ❌ 客户质疑金额时无法解释 |
| **三层**   | 快                         | 快              | 精确且可回溯           | ✅                        |

关键点：**事实表永不计入汇总后就删除**。客户问「这 37 块钱是怎么来的」，必须能一条条列出来。

## 2. 幂等：为什么必须有 idempotencyKey

worker 会重试。同一批嵌入如果被处理两次而不去重，就收了两次钱。

```
idempotencyKey 格式：
  run_step:{stepId}:{kind}        —— Agent 执行中的每一步
  document:{documentId}:{kind}    —— 文档入库
  api:{requestId}:{kind}          —— 直接 API 调用
```

唯一索引在 `usage_events.idempotency_key` 上。写入用 `INSERT ... ON CONFLICT DO NOTHING`。

**验证方式**：在 worker 里人为让同一 job 执行 3 次，断言 `usage_events` 只有 1 行。

## 3. 成本的精度

### 3.1 单位与量纲

- 存储：`Decimal(18,6)`，单位 USD
- 单价：`Decimal(18,8)`，单位 USD / 1M tokens（比成本多 2 位，避免单价本身被截断）

### 3.2 计算规则

```
cached   = min(usage.cachedInputTokens, usage.inputTokens)   ← 夹紧，防负数
uncached = usage.inputTokens - cached
cost = uncached/1e6 * inputPerMtok
     + cached  /1e6 * (cachedPerMtok ?? inputPerMtok)
     + output  /1e6 * outputPerMtok
```

**为什么 `min` 是必须的**：有供应商返回的 `cached_tokens` 会大于 `prompt_tokens`（统计口径 bug）。不夹紧会出现负成本，直接污染账单。

**为什么单价要 8 位小数**：0.00000002 USD/token 这类价格在 6 位小数下会被截断成 0，乘以百万 token 后误差可达数美元。

### 3.3 供应商没返回 usage 时

用 `estimateTokens()` 粗估，并在 `metadata` 里打标：

```json
{ "estimated": true, "method": "char-ratio-v1" }
```

**必须标记**：事后审计时，标记为 estimated 的记录允许 ±20% 误差，未标记的必须精确。否则无法解释对账差异。

## 4. 价格表版本化

供应商改价很频繁。如果价格表是「一张当前价格表」，历史账单就无法复算。

```prisma
model ModelPrice {
  provider   ProviderKind
  model      String
  effectiveFrom DateTime
  @@unique([provider, model, effectiveFrom])
}
```

查询规则：`WHERE effective_from <= <当次调用时间> ORDER BY effective_from DESC LIMIT 1`。

**关键**：用**调用发生时间**查价，不是用结算时间。否则月中改价会影响上半月的账单。

价格缓存同时检查 TTL 和该条价目的生效区间。遇到预定的调价时间，或补记属于上一价格区间的用量，会重新按调用时间查表。回归用例见 `packages/db/src/usage-price-cache.test.ts`。

## 5. 配额：预扣 + 核对

单纯的「查汇总表判断是否超额」有两个问题：

1. 汇总有延迟（最多 1 小时），可能超一大截才发现
2. 高并发下多个请求同时通过检查，集体超额

**方案：Redis 预扣 + 汇总核对**

```
请求进来
  │
  ├─ 1. Redis 原子检查并预扣：INCRBY quota:{tenant}:{period}:{kind} <estimate>
  │      - 若返回值 > 上限 → DECRBY 回滚，返回 402 QUOTA_EXCEEDED
  ├─ 2. 执行调用
  ├─ 3. 写入 usage_events（精确值）
  ├─ 4. 按 (实际 - 预估) 修正 Redis 计数
  └─ 5. 每小时用 usage_daily 校准 Redis（防漂移）
```

**为什么预估而非精确**：调用前拿不到精确 token 数。预估用 `estimateTokens(messages) + maxTokens`（保守高估）。

**为什么需要校准**：Redis 可能重启、修正可能失败。每小时用汇总表覆盖（`SET` 而非 `INCR`），保证最终一致。

**和当前代码的差距**：Redis 不可用时，预扣退回只读检查并放行（`apps/api/src/lib/quota-hold.ts`）。
同一时刻租户限流也放行（`apps/api/src/lib/tenant-rate-limit.ts`）。
并发可以超过月度配额，这段时间的模型成本已经发生。
`BILLING_MODE=stripe` 不会调用 Stripe，超出的用量不会自动向租户扣款。

## 6. 定价策略（平台毛利）

```
售价 = 模型成本 × 倍率 + 席位费
```

| 档位       | 倍率 | 说明                                 |
| ---------- | ---- | ------------------------------------ |
| FREE       | 2.2x | 额度小，倍率高但绝对值低，起引导作用 |
| PRO        | 1.8x | 主力档位                             |
| TEAM       | 1.5x | 量大从优                             |
| ENTERPRISE | 合同 | 单独定价                             |

**BYO 密钥的租户不赚模型差价**：

```ts
if (credential.label.startsWith('tenant:')) {
  unitCostUsd = 0; // 只记用量，不收模型费
}
```

这是**信任设计**：客户自己买的 token，平台再收一遍钱会立刻失去信任。这类租户收「席位费 + 平台费」。

**代价**：BYO 租户的毛利更低。缓解方式是对 BYO 收取固定的平台费（按席位），而不是按用量抽成。

## 7. 出账流程（M4）

```
每月 1 日 02:00
  ├─ 1. 冻结上月 usage_daily（复制快照，避免补数影响已出账单）
  ├─ 2. 计算各项费用（模型/席位/超额）
  ├─ 3. 生成 invoice（status=OPEN）+ lineItems 明细
  ├─ 4. 若有预付费余额：扣减 credit_ledger，余额不足则走支付
  └─ 5. 发邮件 + 触发 Webhook invoice.created
```

**冻结快照是必须的**：如果出账后还有补数（比如某批 embedding 延迟上报），不能修改已发出的账单，
而应生成一张新的调整单（credit note）。这是财务合规要求。

## 8. 对账：怎么确认算对了

每周跑一次离线对账任务：

| 检查项                                               | 期望           | 不一致时                               |
| ---------------------------------------------------- | -------------- | -------------------------------------- |
| `sum(usage_events.cost)` vs `sum(usage_daily.cost)`  | 相等（同窗口） | 说明 rollup 漏了或重复，触发补数       |
| 每个 run 的 `costUsd` vs 其 `run_steps.costUsd` 之和 | 相等           | 说明有步骤未计入                       |
| `usage_daily` 的 token 数 vs 供应商账单              | 差异 < 2%      | 超阈值则排查（可能是 cached 统计口径） |
| 同一 `idempotencyKey` 的行数                         | 恰好 1         | 索引失效                               |
| `credit_ledger` 余额 vs 订阅状态                     | 逻辑一致       | 人工核查                               |

**对账要自动化并告警**。手工对账意味着问题会潜伏几个月。

## 9. 已知风险与缓解

| 风险                       | 影响               | 缓解                                                            |
| -------------------------- | ------------------ | --------------------------------------------------------------- |
| 事实表无限增长             | 查询变慢、磁盘耗尽 | 按月分区（`PARTITION BY RANGE (occurred_at)`），冷分区归档到 S3 |
| 供应商账单与本地计算有差异 | 客户质疑           | 每月抽样核对，差异写进 SLA 说明                                 |
| 客户恶意刷量               | 直接亏损           | 预算上限 + 异常检测（单租户小时成本突增 5 倍告警）              |
| 汇率波动（非 USD 客户）    | 账单金额争议       | 账单币种固定 USD，展示时按出账日汇率换算                        |
| 退款与调整                 | 账目混乱           | 只增不改：调整走新的 credit_ledger 条目，`refId` 指向原账单     |
| 时区导致「月度」边界争议   | 客诉               | 统一 UTC 计算周期，账单上明确写出周期起止时间戳                 |

## 9.1 ⚠️ 可空列参与唯一约束的陷阱（已修复的真实 bug）

这是本项目实际踩到的坑，值得单独记录。

**现象**：`usage_daily` 的 `@@unique([tenantId, projectId, kind, day])` 看起来正确，
但 `projectId` 是可空的。汇总任务执行时**每次都插入新行，从不更新已有行**。

**原因**：PostgreSQL 的 `UNIQUE` 约束把 `NULL` 视为互不相等（`NULL != NULL`）。
SQL 标准如此，Postgres 没有例外。所以下面三行可以同时存在，不违反该唯一约束：

```sql
('t1', NULL, 'LLM_INPUT_TOKENS', '2026-01-01')
('t1', NULL, 'LLM_INPUT_TOKENS', '2026-01-01')
('t1', NULL, 'LLM_INPUT_TOKENS', '2026-01-01')
```

**连带失效**：`ON CONFLICT (tenant_id, project_id, kind, day)` 对这些 NULL 行**永远不命中**，
于是每次都走 INSERT 分支 → 汇总金额成倍膨胀 → 账单直接算错。

**为什么这不是「边界情况」**：`usage_events.project_id` 本来就可空（有些调用不归属具体项目），
而 rollup 的 SQL 直接透传该字段。所以这是**必然发生**的主路径。

**修复**（见 `packages/db/prisma/sql/05_usage_daily_null_fix.sql`）：

```sql
-- 用表达式索引把 NULL 规范化成哨兵值
CREATE UNIQUE INDEX usage_daily_null_safe_uidx
  ON usage_daily (tenant_id, COALESCE(project_id, ''), kind, day);

-- UPSERT 的冲突目标必须与索引表达式**完全一致**才能命中
INSERT INTO usage_daily (...) VALUES (...)
ON CONFLICT (tenant_id, COALESCE(project_id, ''), kind, day)
DO UPDATE SET quantity = usage_daily.quantity + EXCLUDED.quantity;
```

**为什么不用部分索引**：`WHERE project_id IS NOT NULL` 的部分索引只约束非 NULL 行，
NULL 行仍会重复——问题原样存在。

**同类隐患**：`ModelRoute @@unique([tenantId, projectId, alias])` 同样含可空列，
已一并建 NULL-safe 唯一索引 `model_routes_null_safe_uidx`。

**新增审查规则**：任何 `@@unique` 只要包含**可空列**，就必须改用 NULL-safe 表达式索引，
并同步修正 `ON CONFLICT` 的目标。已写入 `07-engineering-standards.md` 的评审清单。

## 10. 实施顺序

1. **M1**：`usage_events` 写入 + 幂等（先把事实记对）
2. **M2**：`usage-rollup` worker + 仪表盘查询接口
3. **M3**：Redis 预扣 + 配额校验
4. **M4**：账单生成 + Stripe + 告警
5. **持续**：每周对账任务

## 9.2 ⚠️ BYO 密钥被重复收费的缺陷（已修复）

**现象**：使用自带密钥（BYO）的客户，账单里仍然被收取了模型费。

**根因**：`usage_events` 没有记录「这次调用用的是平台密钥还是租户自带密钥」。
账单只能把所有成本按「平台承担」处理，于是乘以倍率收费。

后果：客户已经直接向供应商付过钱，平台又收了一遍——**这是重复收费**。

**为什么这个缺陷危险**：

1. 它**多收客户的钱**，方向最坏；
2. 它在账单上看起来完全正常（数字自洽），只有客户自己对账才会发现；
3. 它影响的是 PRO/TEAM 档客户——正是付费意愿最强的那批。

**修复**（见 `07_credential_source_billing.sql`）：

```prisma
enum CredentialSource { PLATFORM, BYO }

model UsageEvent {
  credentialSource     CredentialSource @default(PLATFORM)
  providerCredentialId String?          // 可追溯「哪把密钥花的钱」
}
```

关键点三个：

1. **事实表与汇总表都要有该维度**。只改事实表的话，账单汇总时拿不到来源。
2. **`usage_daily` 的唯一索引必须包含该维度**。
   否则 PLATFORM 与 BYO 会被 `ON CONFLICT` 合并成一行，
   成本加在一起 → 又变回「全部按平台收费」。
3. **`ON CONFLICT` 目标必须与索引逐字一致**。
   这是本项目第三次踩这个坑（前两次是 NULL 与 COALESCE 表达式）。

**验证**（实测数据）：

```
总成本 $55（平台 $25 + BYO $30），PRO 倍率 1.8
  修复前：$55 × 1.8 = $99
  修复后：$25 × 1.8 = $45      ← 少收客户 $54
  账单明细明确列出「免除成本 $30」
```

**遗留**：`providerCredentialId` 已建好字段，但按租户查询凭据使用明细的报表尚未做（M5）。

**审查规则（新增）**：任何影响计费的维度（来源、区域、币种）都必须同时出现在
事实表、汇总表、唯一索引、`ON CONFLICT` 目标四处。缺一处就会算错账。

```text
```
