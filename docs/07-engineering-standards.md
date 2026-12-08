# 工程规范

> 这份文档约束「怎么写代码」，避免每个人按自己的习惯来，最后没有人能读懂整个仓库。

---

## 1. 目录约定

```
apps/api/src/
  lib/            纯工具（无业务语义）：env / logger / errors / jwt / password / slug
  middleware/     请求级钩子：auth / tenant（认证与授权分离）
  plugins/        Fastify 横切插件：error-handler / request-context / security / openapi
  modules/<domain>/
    routes.ts     路由定义 + schema
    service.ts    业务逻辑（**唯一**允许访问数据库的层）
    schemas.ts    该模块的 zod 契约
  types/          类型增强（fastify.d.ts）

apps/worker/src/
  processors/<job>.ts   每个队列一个 processor，纯函数式，无状态
  queues.ts             队列定义与默认 job options
  main.ts               启动与优雅关闭

packages/<name>/src/
  index.ts        唯一出口（exports 指向这里）
  *.ts            内部实现
  *.test.ts       与实现同目录，就近维护
```

**规则**：

- `lib/` 里不允许 import `@orbit/db`（工具层不能有数据依赖）
- `routes.ts` 里不允许直接写 Prisma 查询（必须经 `service.ts`）
- `service.ts` 里不允许构造 HTTP 响应（返回领域对象，由路由转 DTO）

---

## 2. 数据库访问规则

### 2.1 租户数据必须走 `withTenant`

```ts
// ✅ 正确
await withTenant(tenantId, async (tx) => {
  return tx.project.findMany({ where: { tenantId } });
});

// ❌ 错误：RLS 会拒绝（或更糟，在 bypass 上下文里越权）
await prisma.project.findMany();
```

**仍然要手写 `where: { tenantId }`**，即使 RLS 会兜底：

1. RLS 是最后防线，不是唯一防线
2. 显式条件让查询计划能用上 `(tenant_id, ...)` 复合索引
3. 代码可读性：一眼能看出这是租户级查询

### 2.2 `prisma` 直用白名单

只有这些表是**全局表**，可以直接用 `prisma`：

| 表                     | 原因               |
| ---------------------- | ------------------ |
| `user`                 | 跨租户身份         |
| `session`              | 登录前无租户上下文 |
| `plan` / `model_price` | 平台配置，只读     |

其余一律 `withTenant`。

### 2.3 金额与计数

- 金额：`Decimal`，禁止 `Float` / `number` 直接落库
- token 计数：`Int`（不会超过 21 亿）
- 体积：`BigInt`（文件大小可能超 2GB）

---

## 3. 错误处理

### 3.1 用 `AppError` 家族，不要 `throw new Error`

```ts
// ✅
throw new NotFoundError('项目不存在');
throw new ConflictError('该邮箱已注册', { field: 'email' });

// ❌ 会被当成 500，且 message 可能泄露内部信息
throw new Error('project not found');
```

### 3.2 错误码是契约

`code` 一旦发布不能改（只能新增）。前端按 code 做分支，不解析 message。

### 3.3 校验失败统一 422

无论 zod 直接抛出的，还是 Fastify schema 校验失败，最终都收敛成：

```json
{ "error": { "code": "VALIDATION_FAILED", "details": { "issues": [{ "path, "code", "message" }] } } }
```

> 这一点在实现时踩过坑：`fastify-type-provider-zod` 会把 schema 校验错误包装成
> Fastify 的 `error.validation` 数组（statusCode=400），必须显式转换，
> 否则前端要处理两种结构。

---

## 4. 日志

### 4.1 必须带上下文

```ts
request.log.info({ requestId, tenantId, userId }, 'event');
```

`request-context` 插件用 AsyncLocalStorage 提供 `requestId`，`auth` / `tenant` 中间件补充身份。
业务日志通过 `contextFields()` 自动带上。

### 4.2 绝不记录的字段

- 明文密码、token、API Key
- 完整 prompt（可能含用户隐私）
- 完整文档内容
- BYO 密钥（即使是密文）

需要排障时记录：`hash(内容)` + 长度 + 脱敏后前 50 字符，且受 `LOG_LEVEL=debug` 控制。

### 4.3 日志级别约定

| 级别    | 用途                               |
| ------- | ---------------------------------- |
| `fatal` | 进程要退出（启动失败、未捕获异常） |
| `error` | 请求失败、任务永久失败、对账不一致 |
| `warn`  | 业务错误（4xx）、重试、限流触发    |
| `info`  | 请求完成、任务完成、状态变更       |
| `debug` | 中间步骤、批次进度                 |

---

## 5. TypeScript 纪律

### 5.1 禁止 `any`

```ts
// ✅
function parse(input: unknown): Result {
  /* 收窄 */
}

// ❌
function parse(input: any): Result {}
```

### 5.2 `noUncheckedIndexedAccess` 的影响

数组下标访问返回 `T | undefined`：

```ts
const first = items[0];
if (!first) return;        // 必须判空
// 或
const first = items[0]!;   // 仅在确定非空时，且要加注释说明为什么
```

### 5.3 类型收窄在闭包里会丢失

```ts
// ❌ TS 报 "possibly undefined"
for (let i = 0; i < n && current; i++) {
  await fn(async () => current.id); // 闭包执行时 current 可能已变
}

// ✅ 快照到局部常量
for (let i = 0; i < n && current; i++) {
  const node = current;
  await fn(async () => node.id);
}
```

### 5.4 导出类型用 `export type`

`verbatimModuleSyntax: true` 下，纯类型导入必须写 `import type`。

---

## 6. 内部包的编译模式（重要）

`@orbit/*` 包的 `exports` 指向 `./src/index.ts`（TS 源码，不是 `dist/`）。

**消费方如何编译**：

| 消费方                     | 方式                                     |
| -------------------------- | ---------------------------------------- |
| `apps/api` / `apps/worker` | tsup 的 `noExternal: [/^@orbit\//]` 内联 |
| `apps/web`                 | `next.config.ts` 的 `transpilePackages`  |
| 单元测试                   | vitest 直接跑 TS                         |

**后果与注意事项**：

1. 包级 `tsconfig.json` **不要设 `rootDir`**。设了之后，跨包引用会报
   「File is not under rootDir」——因为是源码直接引用，不是编译产物。
2. 包级 tsconfig 用 `noEmit: true`，只做类型检查。
3. **`@prisma/client` 必须 external**。它是 CJS + 原生引擎，被内联进 ESM 产物后
   会变成 `Dynamic require of "fs" is not supported`，构建通过但**启动即崩**。
   这是实际踩过的坑，已写进两个 tsup 配置的注释。
4. 因为 external 了 Prisma，消费方必须把它声明为**直接依赖**
   （pnpm 严格隔离，不会从 `@orbit/db` 传递过来）。

---

## 7. 测试规范

### 7.1 分层

| 类型 | 位置                        | 依赖                         | 跑的速度 |
| ---- | --------------------------- | ---------------------------- | -------- |
| 单元 | `src/*.test.ts`             | 无外部依赖                   | < 1s     |
| 集成 | `src/*.integration.test.ts` | Testcontainers（PG + Redis） | 10-30s   |
| E2E  | `test/e2e/*.test.ts`        | 完整栈                       | 分钟级   |

默认 `pnpm test` 只跑单元测试。集成测试在 CI 单独跑。

### 7.2 优先测什么

按「出错代价 × 出错概率」排序：

1. **计费与成本核算** —— 错了是真金白银
2. **加密** —— 错了是数据泄露
3. **网关的降级与重试** —— 错了难复现
4. **多租户隔离** —— 错了是重大事故
5. **切分与检索** —— 错了是质量问题，可迭代

### 7.3 测试命名

用中文描述**行为**，不是描述实现：

```ts
// ✅
it('租户不匹配时解密失败（AAD 绑定）', () => {});

// ❌
it('decryptSecret 返回 throw', () => {});
```

### 7.4 数据库层验证（不需要 Docker）

CI 与很多开发机没有 Docker，但**迁移与 RLS 恰恰是最不能靠「看代码」验证的部分**。

用 PGlite（PostgreSQL 编译为 WASM）跑真实 PG 语义：

```bash
pnpm --filter @orbit/db verify:db
```

它做 20 项检查，覆盖：

| 类别           | 检查内容                                                           |
| -------------- | ------------------------------------------------------------------ |
| Schema         | Prisma 生成的 DDL 能否建表（31 张表）                              |
| 原生 SQL       | 5 个 SQL 文件能否全部执行                                          |
| RLS            | SELECT / INSERT / UPDATE / DELETE 四个方向的租户隔离               |
| 隔离正确性     | 跨租户 DELETE 必须影响 0 行、UPDATE 必须影响 0 行、INSERT 必须报错 |
| append-only    | `audit_logs` / `usage_events` 的改写必须被触发器拒绝               |
| NULL-safe 约束 | UPSERT 累加正确，并**反证**旧写法确实失效                          |
| 索引与种子     | HNSW 索引、FORCE RLS 覆盖表数、套餐与价格种子                      |

**关键坑（已踩）**：RLS 要生效，连接用户必须是非超级用户。超级用户（含表 owner）会绕过所有策略。
脚本里专门创建 `orbit_app`（`NOSUPERUSER NOBYPASSRLS`）并用 `SET ROLE` 切换。

**它不验证什么**：性能与索引选择（需要真实数据量 + `EXPLAIN`）、并发与锁行为、
`pg_trgm` / `pg_stat_statements`（PGlite 不提供这两个扩展）。

**这条路线的价值**：本项目的两个真实 bug —— 可空列唯一约束失效、`ModelPrice` 非空字段卡住种子数据 ——
都是它发现的，而不是类型检查或单元测试。

### 7.5 测试的优先级

按「出错代价 × 出错概率」排序：

1. **计费与成本核算** —— 错了是真金白银
2. **加密** —— 错了是数据泄露
3. **数据库层（迁移 / RLS / 约束）** —— 错了是静默错误，最难发现
4. **网关的降级与重试** —— 错了难复现
5. **切分与检索** —— 错了是质量问题，可迭代

### 7.6 早期实测摘录

下面的数字是当时的记录，已经被后续提交超过。当前通过数以 `docs/09-delivery-status.md` 和 CI 为准。

```
单元测试   116 passed
SQL 不变量  14 条（静态检查 schema 与 SQL 一致性）
数据库验证  20 项全部通过（真实 PG 语义）
typecheck  10/10
lint       0 error
```

---

## 8. 提交与评审

### 8.1 提交信息

```
<type>(<scope>): <subject>

feat(api): 增加项目归档接口
fix(llm): 修复流式降级导致重复输出的问题
refactor(rag): 归一化时保护 Markdown 结构
docs: 补充计费对账流程
test(crypto): 覆盖 AAD 上下文不匹配场景
```

### 8.2 评审必查项

- [ ] 是否新增了 `withBypass`？理由是否登记？
- [ ] 租户级查询是否都带了 `tenantId` 条件？
- [ ] 金额计算是否用 Decimal，是否有精度测试？
- [ ] 日志里是否有敏感信息？
- [ ] 新增错误码是否与已有语义冲突？
- [ ] 是否可能是破坏性变更（错误码、API 形状、队列名）？
- [ ] **新增的 `@@unique` 是否包含可空列？** 若是，必须改用 NULL-safe 表达式索引
      （`COALESCE(col, '')`），并同步修正所有 `ON CONFLICT` 的目标表达式。
      否则约束静默失效、`ON CONFLICT` 永不命中——见 [05-billing §9.1](05-billing-and-metering.md)。
- [ ] 新增的 `upsert` / `ON CONFLICT` 是否与某个**真实的**唯一索引精确匹配？
      （用 `\d+ <table>` 确认索引存在且表达式一致，不要凭 Prisma schema 想象）

---

## 9. 常用命令

```bash
pnpm install          # 安装依赖
pnpm infra:up         # 启动 PG / Redis / MinIO / Mailpit
pnpm db:generate      # 生成 Prisma Client
pnpm db:migrate       # 应用迁移
pnpm db:sql           # 应用原生 SQL（RLS / 索引 / 套餐）
pnpm db:seed          # 种子数据

pnpm dev              # 全部应用开发模式
pnpm typecheck        # 全仓库类型检查
pnpm test             # 单元测试
pnpm build            # 构建

pnpm --filter @orbit/api dev      # 只跑 API
pnpm --filter @orbit/worker dev   # 只跑 worker
```

---

## 10. 已知的工程债（诚实记录）

| 债                                                   | 影响                                             | 计划                                                |
| ---------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------- |
| ~~`document_chunks.embedding` 逐条 INSERT~~ 已改批量 | —                                                | 已完成（`INSERT ... SELECT ... FROM (VALUES ...)`） |
| ~~限流用内存存储~~ 已切 Redis                        | 生产多实例共用 Redis。Redis 不可用时放行，见下文 | 已完成                                              |
| `usage_events` 未分区                                | 百万行后查询变慢                                 | M4 按月分区                                         |
| 中文全文检索用 `simple` 配置                         | 按字切，效果一般                                 | M3 接 zhparser 或 ES                                |
| webhook 密钥解密用动态 import                        | 略慢，且不利打包分析                             | 静态导入即可                                        |
| worker 所有队列同进程                                | 单队列积压会互相影响                             | 按队列拆进程                                        |
| CI 的 `verify:db` 仍用 PGlite                        | 每次推送不覆盖真实连接池和锁                     | 真实库上的 33 项是 docs/09 里的一次性记录           |

---

## 限流：已从内存切到 Redis（多实例前提）

### 旧状态（已修复）

`@fastify/rate-limit` 默认内存 store。N 个实例各算各的配额，
实际限流放宽 N 倍。3 个实例 = 每个租户能发 3 倍请求量。

### 现实现

`apps/api/src/lib/rate-limit-store.ts` 提供 `RedisRateLimitStore`：

- **Lua 脚本保证 INCR + PEXPIRE 原子性**
  分开执行时若进程崩溃，计数器永不过期 → 用户被永久限流
- **只在首次创建时设过期**
  每次 INCR 都 PEXPIRE 会不断重置窗口 → 永远到不了上限（等于没限流）
- **fail-open 降级**
  Redis 不可用时放行而非拒绝。理由：限流是防刷量，优先级低于可用性；
  且平台有第二道防线（配额校验，不依赖 Redis）。
  「限流器挂了拒绝一切」会把 Redis 抖动放大成全站 100% 故障。
- **熔断器（关键）**
  首次失败后 30s 内不再尝试 Redis。
  压测发现：不熔断时每个请求要等 1s 超时 —— 即使 fail-open 放行，
  全站响应也被拖慢 1 秒，等于把「限流不可用」变成「全站性能故障」。
  实测：熔断后 800~1000ms → 2ms。
- **告警去重**
  降级只告警一次（实例级标记，非静态——静态会跨实例泄漏状态）。

### 配置

`NODE_ENV=production` 时自动启用 Redis store；开发/测试用内存（无需起 Redis）。
启动日志会打印 `store: redis|memory`，便于确认。

### 验证

- 15 个单元测试（窗口语义、原子性、降级、熔断、实现一致性）
- 运行时验证：Redis 不可达时 401（非 500），耗时 2ms，降级日志仅 1 条

---

## ⚠️ `prisma db push` 会删掉原生 SQL 创建的索引

**现象**：本地跑过 `pnpm db:push` 之后，HNSW 向量索引、NULL-safe 唯一索引等
全部消失，冒烟测试报「HNSW 索引缺失」。

**原因**：`db push` 会按 Prisma schema 对齐数据库结构。
Prisma schema 里没有声明这些索引（它们是用 `03_indexes.sql` 等原生 SQL 建的），
所以 push 时被当作"多余对象"删除。

**影响**：

- 向量检索退化为全表扫描（数据量大时极慢）
- 用量汇总可能重复累加（NULL-safe 唯一索引没了 → 账单算错）

**正确做法**：

```bash
# 本地开发：push 之后**必须**重新应用 SQL
pnpm db:push
pnpm --filter @orbit/db run sql:apply   # ← 不能省

# 或直接跑冒烟测试确认
pnpm smoke --api http://localhost:4000
```

**生产环境不受影响**：用 `prisma migrate deploy`（按迁移文件执行），
不会删除未在 schema 中声明的索引。migrator 服务在迁移后会自动跑 `sql:apply`。

**根因层面的改进**：理想做法是把这些索引用 Prisma 的
`@@index` 无法表达的表达式写进 migration SQL 文件，让 Prisma 感知到它们。
当前用 `sql:apply` 幂等重放来保证一致性。
