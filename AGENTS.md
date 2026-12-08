# AGENTS.md —— 给 AI 协作者的工作约定

> 这份文件会被 AI 编码助手自动加载。**请在每个任务开始时读完它**，
> 尤其是「工作流铁律」一节。

---

## 一、工作流铁律

### 1. 任务状态必须**实时**更新，不能等用户问

使用 `todo_write` 建立任务列表后，**每完成一项就立即标记 `completed`**。

❌ 错误做法：

- 建了 9 个任务 → 全部做完 → 提交推送 → **忘记更新状态**
- 用户看到进度条一直停在「1 进行中 / 9 待处理」，与实际严重脱节

✅ 正确做法：

- 建任务 → 做一项 → **立刻更新一项** → 做下一项
- 一批任务完成后，回头确认列表里没有残留的 `pending` / `in_progress`

**为什么重要**：进度条是用户判断「还要等多久」的唯一依据。
长期不更新等于欺骗用户，不如不建任务列表。

> 教训来源：2026-11-28 连续两轮都忘记更新，用户两次提醒。

### 2. 声称「已验证」前必须真的跑过

本项目的历史教训（都是实际踩过的）：

| 声称                  | 实际                                   |
| --------------------- | -------------------------------------- |
| 「生产 compose 可用」 | 缺 `RUNTIME_DATABASE_URL`，启动即失败  |
| 「管理端完成」        | 接口全部 403（前置检查逻辑错误）       |
| 「审计已落地」        | 只有 1 个写入点，查询接口 0 个         |
| 「文档已更新」        | 数字写错（552 vs 566、17 页 vs 14 页） |

**规则**：

- 每个「✅」都要有**可执行的复核命令**
- 改完文档要重跑文档一致性测试
- 用真实服务验证，不能只看类型检查通过

### 3. 改完代码必须重跑 lint

`biome check` 会因格式化差异报错，而**单次 `--write` 未必收敛**。
实际遇到过多次「改完文件 → lint exit 1 → 再 write 一次才过」。

固定流程：

```bash
pnpm lint          # 只读，必须 exit 0
```
若失败，再跑 `npx biome check --write .` 并复查。

### 4. 用 `edit` 工具改代码，不要用 PowerShell 做字符串替换

PowerShell 会：

- 把 `` `n `` 当字面字符写入（产生残留代码）
- 破坏中文编码（产生 U+FFFD）
- 在含引号/反引号的模板字符串上直接语法报错

**只用 PowerShell 做**：读文件、跑命令、查状态。
**改文件一律用** `edit` / `write`。

改完中文文件后，扫一遍 U+FFFD：

```powershell
$c=[System.IO.File]::ReadAllText($f); if($c.Contains([char]0xFFFD)){"DAMAGED"}else{"OK"}
```

---

## 二、项目结构速查

```
apps/
  api/       Fastify 服务（REST + SSE），68 个路由
  worker/    BullMQ 消费者（5 个队列）
  web/       Next.js（24 个页面：租户端 18 + 管理端 6）

packages/
  config/    环境变量校验 + 常量（含 PLATFORM_EMBEDDING_DIMENSIONS）
  contracts/ 前后端共享 Zod schema —— **唯一契约来源**
  crypto/    AES-256-GCM 信封加密 + 哈希
  db/        Prisma schema + 迁移 SQL + 计费计算
  llm/       模型网关（重试 / 降级 / 成本 / 路由）
  rag/       切分、解析、混合检索
  sdk/       对外 TypeScript SDK
  storage/   对象存储（本地 / 内存 / S3 接口）
  ui/        设计系统
```

---

## 三、关键约束（违反会导致运行时错误）

### 数据库连接是两条

直接运行 API、Worker 和数据库脚本时，使用下列变量名。

| 变量                   | 角色                                  | 用途                          |
| ---------------------- | ------------------------------------- | ----------------------------- |
| `DATABASE_URL`         | 表 owner / 迁移账号                   | `migrate deploy`、`sql:apply` |
| `RUNTIME_DATABASE_URL` | **非特权**（NOSUPERUSER NOBYPASSRLS） | api / worker 运行时           |

⚠️ **生产环境缺 `RUNTIME_DATABASE_URL` 会启动失败**（有意为之）。
超级用户和带 `BYPASSRLS` 的角色可绕过 RLS。表启用 `FORCE ROW LEVEL SECURITY` 后普通 owner 也受策略约束，但 owner 仍可修改表策略，应用应使用单独的非特权账号。

使用生产 compose 时，在 `.env.production` 中填写 `MIGRATION_DATABASE_URL`（owner）和 `DATABASE_URL`（运行时账号）。compose 会将二者映射到各容器需要的变量。

验证：`SELECT row_security_active('public.projects')` 必须返回 `t`。

### `withBypass` 必须在白名单里

关闭 RLS 的调用只能出现在 `packages/contracts/src/invariants/bypass-allowlist.ts` 的 `BYPASS_ALLOWLIST`。
未登记的文件会让 `pnpm check:invariants` 失败。登记了却不再调用，也会失败。
请求路径上的文件要在注释里写明查询怎么收窄。说明见 `docs/06-security-and-compliance.md`。

### 向量维度固定 1536（ADR-013）

改动涉及四处，必须同步：

1. `schema.prisma` 的 `vector(1536)`
2. SQL 的 `app.embedding_dimensions()`
3. `packages/config` 的 `PLATFORM_EMBEDDING_DIMENSIONS`
4. `knowledge_bases` 的 CHECK 约束

**入库与查询必须同维度**，否则相似度计算无意义且不报错。

### `prisma db push` 会删掉原生 SQL 创建的索引

HNSW / NULL-safe 唯一索引是 `sql:apply` 建的，Prisma schema 不认识它们。

```bash
pnpm db:push
pnpm --filter @orbit/db run sql:apply   # ← 不能省
```

生产用 `migrate deploy` 不受影响。

### BullMQ jobId 不能含冒号

会抛 `Custom Id cannot contain :`。用 `run_` / `wh_` / `doc_` 前缀。

### 计费维度必须四处同步

任何影响计费的维度（来源、区域、币种）都要同时出现在：

1. 事实表（usage_events）
2. 汇总表（usage_daily）
3. 唯一索引
4. `ON CONFLICT` 目标

缺一处就会算错账。这是**第三次**踩同类坑。

---

## 四、验证命令

```bash
pnpm test              # 1264 个单元测试
pnpm typecheck         # 12 个包
pnpm lint              # 只读，exit 0
pnpm check:invariants  # 跨文件不变量（15 条规则，含 withBypass 白名单）
pnpm build             # 4 个产物
pnpm verify:browser    # 32 项真实 Chrome E2E
pnpm smoke             # 部署后自助验证（20 项）

# 集成验证（起真实服务）
pnpm --filter @orbit/db run verify:db          # 33 项
pnpm --filter @orbit/api run verify:chat       # 13 项
pnpm --filter @orbit/sdk run verify:sdk        # 17 项
pnpm --filter @orbit/worker run verify:agent   # 16 项
pnpm --filter @orbit/worker run verify:approval # 20 项
pnpm --filter @orbit/worker run verify:tool    # 26 项
```

### 跨文件不变量（`pnpm check:invariants`）

**这是对"逐个缺陷写断言"的补充，不是替代。**

逐个缺陷的源码断言能防"某处被改回去"，但防不住两类反复出现的问题：

1. **同一缺陷模式在多处** —— 第十二轮里 `skipVectorOnMissingQueryVector`
   在 chat 修了、worker 的检索节点漏了，因为断言只盯着自己那一处。
2. **字段定义处与传递处脱节** —— `embeddingUsage.priced` 字段定义了、
   记账处读了，但构造点没传 → 恒 false。

不变量反过来做：从**规则**出发扫描全部相关文件，新增调用点自动纳入。
规则在 `packages/contracts/src/invariants/*.ts`，测试在同级 `invariants.test.ts`。

**新增这类"必须处处一致"的约束时，加一条规则而不是加十条断言。**

框架要点：

- `stripComments()` 先剥注释再检查 —— 本仓库注释里有大量反面示例
  （"早期是裸的 `prisma.platformAuditLog.create(...)`"），不剥会满屏假违规
- 每条规则**必须有负向测试**：喂一段故意写错的代码，断言它真的会报。
  否则规则永远返回"无违规"，看着是绿的、实际什么都没检查
- 违规报告带 `文件:行号 + 代码片段 + 为什么`，比 vitest 的"1 failed"可读

### 三层防护，以及**每一层的真实边界**

加固时反复踩到"以为挡住了、其实没挡"。下面是实测出来的边界，
写在这里是为了避免下次又高估某一层：

| 层           | 能挡住                                                                | **挡不住**                                      |
| ------------ | --------------------------------------------------------------------- | ----------------------------------------------- |
| 类型系统     | 字段漏传（`TS2741`）、状态未选（判别联合）、读到不该读的东西（brand） | "假装用过" —— `void pending` 让编译器认为已使用 |
| 跨文件不变量 | 语义约束、`void pending` 这类假消费、注释里的反面示例                 | 算得对不对、并发时序                            |
| 行为测试     | 计算正确性、并发/时序、真实 SQL 语义                                  | 覆盖面之外的角落                                |

几条**必须记住的**实测结论：

1. **brand 类型只保证"读不到"，不保证"一定会用"**。
   `PendingDeliveryIds` 把 id 藏进闭包后，调用方确实拿不到任何一条 id，
   但 `void pending;` 依然能让 `tsc` 通过（若同时删掉不再需要的导入）。
   所以"必须消费"只能靠不变量扫描，两者缺一不可。

2. **`@ts-expect-error` 是验证类型约束的唯一硬证据**。
   品牌字段第一次写成可选（`readonly [K]?: true`）时，字面量可以省略它，
   品牌完全失效 —— 是 `Unused '@ts-expect-error' directive` 报出来的
   （"本该编译失败的写法居然通过了"）。没有这条反向测试，那个 brand
   会安静地什么都不挡，而你会以为它有效。

3. **推导类型不要用 `as const` 收窄字面量**，否则 `readonly ['kb1']`
   与 `string[]` 不兼容，会把正常代码变成类型错误。
   需要单个字段的字面量时用 `true as const`。

4. **改类型时，报错数量就是"同类缺陷还有多少处"的度量**。
   把 `VectorInput` 改成判别联合时，15 处测试调用点一次性全报 ——
   它们原本都是"什么都不声明"的写法，正是要被禁掉的形态。
   不要抱怨报错多，那是这套机制在替你盘点。

**干净部署演练**（改迁移后必跑）：

```bash
# 1. 在本地开发容器创建专用空库。名称已被使用时，另选一个新的演练库名。
docker exec orbit-postgres createdb -U orbit orbit_fresh

# 2. 先在当前 shell 设置 DATABASE_URL 和 RUNTIME_DATABASE_URL，确认两条地址均指向演练库
pnpm --filter @orbit/db run migrate:deploy

# 3. SQL + 运行时角色
pnpm --filter @orbit/db run sql:apply

# 4. seed（不会自动提权，需手工指定 PLATFORM_ADMIN_EMAIL）
pnpm --filter @orbit/db run seed

# 5. 启动连接该演练库的 API，再从仓库根目录冒烟
node scripts/smoke-test.mjs --api http://127.0.0.1:4000
```

---

## 五、代码风格约定

- **注释解释「为什么」，不解释「是什么」**。
  尤其是那些「看起来多余但缺了会出事」的防御性代码。
- **踩过的坑写进注释**，标注「⚠️」与真实后果。
- 提交信息用中文，包含：问题背景 → 根因 → 修复 → 验证方式。
- 每个修复配**回归测试**（优先源码级断言，防止被改回去）。

---

## 六、当前已知限制

| 项                | 状态                                                          |
| ----------------- | ------------------------------------------------------------- |
| 真实 embedding    | 2026-11-28 有实测记录（见 docs/09），复跑需配置模型和可用额度 |
| Docker 容器内运行 | ✅ 已验证（2026-11-28）：镜像构建 + 容器内冒烟 20/20          |
| Webhook 真实投递  | ✅ 已验证：投递成功 + 接收方独立验签通过                      |
| 限流多实例        | ✅ 已切 Redis（含熔断降级）                                   |
| 干净部署演练      | ✅ 已验证：空库 → 33 表 → 冒烟 20/20                          |
| Stripe 真实收款   | ❌ 未接入                                                     |
| SSO / GDPR        | ❌ 未实现                                                     |

### Webhook 验证方式

```bash
# 1. 起接收器（记录完整签名到 .data/webhook-received.jsonl）
node scripts/webhook-receiver.cjs

# 2. 建端点并触发投递（见 probes 或管理端 UI）

# 3. 验签（接收方视角）
node scripts/verify-signature.mjs <secret> "<t=...,v1=...>" '<rawBody>'
```

⚠️ **签名必须完整比较**：`t=...,v1=` 后面是 64 字符 hex。
用日志打印时**不要截断** —— 曾因 `slice(0,60)` 截掉后半段，
导致"看起来相同但验证失败"，白排查半小时。

⚠️ **`MASTER_ENCRYPTION_KEY` 必须稳定**：端点创建时用它加密 secret，
worker 用同一个 key 解密。轮换 key 会让**所有已有 Webhook 失效**
（表现为 delivery 标 DEAD + "签名密钥无法解密"）。
此时只能重建端点 —— 重试不会恢复。

详见 `docs/09-delivery-status.md`（**诚实交付说明**）。
