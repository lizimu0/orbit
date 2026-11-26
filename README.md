# Orbit

> **AI 原生 SaaS 平台基础设施** —— 多租户 + 模型网关 + RAG 知识库 + Agent 运行时 + 用量计费。

一次搭好企业级 AI 应用的骨架，而不是从零造网关、RAG 和计费系统。

---

## 这是什么

Orbit 解决的是「AI 功能 POC 很快，上生产很难」的问题：

| 问题                             | Orbit 的做法                                           |
| -------------------------------- | ------------------------------------------------------ |
| 每家业务线各自调 API，Key 满天飞 | 统一模型网关（别名抽象 + 自动降级）                    |
| 成本月底才炸                     | 三级用量计量（租户/项目/步骤），精确到 6 位小数        |
| 换模型要改代码回归一周           | 业务只写 `smart` / `fast`，换模型改配置即可            |
| 回答不准、瞎编                   | 混合检索 RAG（向量 + 关键词 + RRF 融合），带可点击引用 |
| 出了事故查不到                   | run/step 全链路记录，版本不可变可重放                  |
| 客户要求数据隔离与密钥自持       | 行级 RLS + BYO 密钥信封加密                            |

**不是**低代码搭建器，**不是**模型训练平台，**不是**通用 BI。

---

## 当前状态

**M0（地基）已完成并通过验证。**

| 项                     | 状态                                              |
| ---------------------- | ------------------------------------------------- |
| 10 个 tsc 项目类型检查 | ✅ 全部通过                                       |
| 单元测试               | ✅ 116 个通过（含 14 条 SQL 不变量检查）          |
| Biome lint             | ✅ 0 error（4 个已知复杂度 warning）              |
| API 构建与启动         | ✅ 构建成功，HTTP 服务实测正常                    |
| Worker 构建            | ✅ 构建成功                                       |
| Web 构建               | ✅ Next.js 生产构建成功（13 个路由）              |
| Prisma schema          | ✅ 通过校验，Client 生成成功                      |
| OpenAPI 契约生成       | ✅ 11 个路由 + 2 种鉴权方案                       |
| **数据库层验证**       | ✅ **20/20 通过，真实 PostgreSQL 语义（PGlite）** |

> ✅ **数据库层已在真实 PG 语义下验证过**。本机没有 Docker，所以用 PGlite
> （PostgreSQL 编译为 WASM）执行了真实 DDL 与 SQL：31 张表建成、5 个原生 SQL 全部应用、
> RLS 四个方向的租户隔离全部生效、append-only 触发器与 NULL-safe 唯一约束均按预期工作。
>
> 一条命令复现：`pnpm --filter @orbit/db verify:db`
>
> **它不覆盖什么**：性能与索引选择（需要真实数据量 + `EXPLAIN`）、并发与锁、
> `pg_trgm` / `pg_stat_statements`（PGlite 不提供这两个扩展）。
> 首次在 Docker 环境跑 `db:migrate` 时，仍需留意这几项。

### 已验证的行为

- `/healthz` 返回 200，`/readyz` 在无 DB 时正确返回 503（liveness 与 readiness 分离）
- 未认证访问 `/v1/projects` → 401 + 统一错误结构
- 非法注册请求 → 422 `VALIDATION_FAILED` + 字段级 `issues`
- 不存在的路由 → 404 + 统一错误结构
- `/openapi.json` 正确生成完整 spec
- `seed.ts` 在无数据库时给出清晰错误（`P1001 无法连接`），不会误报配置问题
- RLS：跨租户 SELECT 返回 0 行、DELETE/UPDATE 影响 0 行、INSERT 被拒绝
- 无租户上下文时任何租户表都读不到数据

### 验证过程中修掉的真实缺陷

这三个 bug **都不是**靠读代码发现的，而是被真实执行暴露出来的：

**1. 可空列参与唯一约束导致账单算错**（详见 [05-billing §9.1](docs/05-billing-and-metering.md)）

`usage_daily` 的 `@@unique([tenantId, projectId, kind, day])` 中 `projectId` 可空，
PostgreSQL 视 `NULL != NULL`，唯一约束对租户级用量**完全失效**，`ON CONFLICT` 永不命中，
汇总重复累加。已改用 NULL-safe 表达式索引，且验证脚本会**反证**旧写法确实失效。

**2. `ModelPrice` 非空字段卡住价格种子**

`inputPerMtok` / `outputPerMtok` 原本非空，但嵌入模型只有 embedding 价格。
插入时只能填 0——而 0 表示「免费」，与「此概念不适用」混淆，会让对账出错。
已改为可空，并让 `ModelPricing` 接口与成本核算正确处理缺失值。

**3. `normalizeText` 破坏 Markdown 结构**

原本无差别合并所有换行，会把 `## 标题\n正文` 吞成一行，
导致 markdown 切分策略静默退化为普通切分。已改为按行判断结构语义，并补 7 条保护测试。

---

## 快速开始

### 前置要求

- Node.js ≥ 22.12
- pnpm ≥ 10
- Docker + Docker Compose（**必须**，否则无法跑数据库）

### 步骤

```bash
# 1. 安装依赖（会自动编译 argon2 / prisma 等原生模块）
pnpm install

# 2. 配置环境变量
cp .env.example .env
# 生成主密钥（用于加密 BYO 供应商密钥）
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
# 把输出填到 .env 的 MASTER_ENCRYPTION_KEY

# 3. 启动基础设施（PG + pgvector / Redis / MinIO / Mailpit）
pnpm infra:up

# 4. 初始化数据库（迁移 → 原生 SQL → 种子数据）
pnpm db:generate
pnpm db:migrate
pnpm db:sql          # RLS 策略、向量索引、套餐价格
pnpm db:seed

# 5. 启动
pnpm dev             # 同时启动 web(3000) / api(4000) / worker
```

打开 <http://localhost:3000>，用种子账号登录：

```
demo@orbit.local
orbit-demo-2026
```

API 文档：<http://localhost:4000/docs>（仅开发环境）

### 如果第 4 步失败

`pnpm db:migrate` 或 `pnpm db:sql` 可能报错，这是**预期内的**（见上文「当前状态」）。常见问题：

| 报错                                    | 原因                               | 解决                                                     |
| --------------------------------------- | ---------------------------------- | -------------------------------------------------------- |
| `extension "vector" is not available`   | 镜像不含 pgvector                  | 确认用 `pgvector/pgvector:pg16` 镜像（compose 里已指定） |
| `permission denied to create extension` | 非超级用户                         | 用 compose 里的默认用户（orbit 是超级用户）              |
| `type "usage_kind" does not exist`      | 迁移未包含枚举                     | 先跑 `prisma migrate dev`，再跑 `db:sql`                 |
| RLS 策略报 `must be owner of table`     | Prisma migrate 与 SQL 步骤角色不同 | 确认两步用同一个 `DATABASE_URL`                          |

---

## 仓库结构

```
apps/
  api/        Fastify 5 —— 认证、项目、租户、健康检查、OpenAPI
  web/        Next.js 15 —— 营销页、登录注册、Dashboard、项目列表
  worker/     BullMQ —— 文档入库、Agent 运行、Webhook 投递、用量汇总
packages/
  config/     环境变量校验（Zod，启动即失败）+ 共享常量
  contracts/  前后端共用的 Zod 契约（唯一真相来源）
  crypto/     AES-256-GCM 信封加密 + 令牌哈希
  db/         Prisma schema + withTenant（RLS）+ 原生 SQL（索引/RLS/套餐）
  llm/        模型网关：路由、降级、重试、成本核算、[OI]/Anthropic 驱动
  rag/        文档切分（4 种策略）+ 混合检索（RRF 融合、去重、预算裁剪）
  ui/         Tailwind 组件库（手写 shadcn 风格）
docs/         设计文档（见下）
```

---

## 文档

| 文档                                                                | 内容                                     |
| ------------------------------------------------------------------- | ---------------------------------------- |
| [01-vision.md](docs/01-vision.md)                                   | 产品定义、用户旅程、商业模式、成功指标   |
| [02-architecture.md](docs/02-architecture.md)                       | 系统分层、数据流、扩展性、技术选型总表   |
| [02b-adr.md](docs/02b-adr.md)                                       | 12 条架构决策记录（背景/选项/决定/后果） |
| [03-roadmap.md](docs/03-roadmap.md)                                 | M0-M5 里程碑与任务拆解                   |
| [04-llm-gateway-and-rag.md](docs/04-llm-gateway-and-rag.md)         | 网关重试/降级规则、RAG 检索与评估        |
| [05-billing-and-metering.md](docs/05-billing-and-metering.md)       | 三层计量、幂等、配额、对账               |
| [06-security-and-compliance.md](docs/06-security-and-compliance.md) | 威胁模型、多租户隔离、SSRF、提示词注入   |
| [07-engineering-standards.md](docs/07-engineering-standards.md)     | 代码规范、测试策略、已知工程债           |

---

## 核心技术决策

详见 [ADR 文档](docs/02b-adr.md)，这里列出最关键的四条：

**1. 单库多租户 + Postgres RLS**
共享 schema + 每行 `tenant_id` + `FORCE ROW LEVEL SECURITY`。上万租户时运维成本恒定，
隔离由数据库强制而非应用自觉。代价是热点租户需要后续分片。

**2. 模型别名抽象**
业务只写 `smart` / `fast`，别名到具体模型的映射存数据库、可热更新。
换模型零代码改动，天然支持降级与灰度。

**3. 内部包导出 TS 源码**
`@orbit/*` 的 exports 指向 `src/index.ts`，消费方负责编译。
消除「改 A 包必须先 build 才能 typecheck B 包」的循环。

**4. 用了量事实表 + 日汇总**
事实表 append-only 且带幂等键（重试不重复计费），汇总表供仪表盘快速查询。
客户问「这 37 块怎么来的」必须能一条条列出来。

---

## 开发命令

```bash
pnpm dev                  # 全部应用
pnpm --filter @orbit/api dev      # 只跑 API
pnpm --filter @orbit/worker dev   # 只跑 worker

pnpm typecheck            # 全仓库类型检查
pnpm test                 # 单元测试（无需 DB）
pnpm build                # 构建

pnpm db:generate          # 生成 Prisma Client
pnpm db:migrate           # 应用迁移
pnpm db:sql               # 应用原生 SQL（幂等，可重复跑）
pnpm db:seed              # 种子数据
pnpm db:studio            # Prisma Studio

pnpm infra:up             # 启动依赖
pnpm infra:down           # 停止
pnpm infra:reset          # 清库重建
```

---

## 下一步

按 [03-roadmap.md](docs/03-roadmap.md)：

- **M1**（5-7 天）：文档入库 → 混合检索 → Playground 带引用问答
- **M2**（4-6 天）：API Key、SDK、Webhook
- **M3**（8-10 天）：Agent 运行时（编排图、工具、审批）
- **M4**（6-8 天）：配额、计费、账单
- **M5**（10-15 天）：SSO、审计导出、私有化

M1 是产品价值最集中的阶段，建议优先。

---

## License

私有项目，保留所有权利。
