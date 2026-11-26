# Orbit — 架构设计

## 1. 系统全景

```
                         ┌───────────────────────────┐
   浏览器 / SDK ─────────▶│   apps/web (Next.js 15)   │  RSC + 少量客户端组件
                         └─────────────┬─────────────┘
                                       │ HTTPS / fetch (cookie 鉴权)
                         ┌─────────────▼─────────────┐
                         │   apps/api (Fastify 5)    │  同步请求路径
                         │  auth / projects / chat   │
                         └──┬──────────┬──────────┬──┘
                            │          │          │
              ┌─────────────▼──┐  ┌────▼─────┐  ┌─▼──────────────┐
              │  PostgreSQL 16 │  │  Redis 7 │  │  S3 / MinIO    │
              │  + pgvector    │  │ 队列/限流 │  │  文档/导出物   │
              └─────────────┬──┘  └────┬─────┘  └────────────────┘
                            │          │
                         ┌──▼──────────▼──┐
                         │ apps/worker    │  异步长任务
                         │ BullMQ Workers │
                         └──┬──────────┬──┘
                            │          │
                   ┌────────▼───┐  ┌───▼─────────────┐
                   │ 模型网关    │  │ 检索器 (hybrid) │
                   │ @orbit/llm │  │ @orbit/rag      │
                   └────────────┘  └─────────────────┘
```

## 2. 为什么这样切分

### 2.1 同步路径与异步路径必须分开

|          | 同步（api）               | 异步（worker）                           |
| -------- | ------------------------- | ---------------------------------------- |
| 特征     | 用户等着看结果，P99 < 10s | 几十秒到几分钟                           |
| 例子     | 登录、列表、对话流式响应  | 文档解析嵌入、Agent 长任务、Webhook 重试 |
| 失败处理 | 立刻返回错误，用户重试    | 重试 + 死信 + 告警                       |
| 扩容     | 按 QPS 水平扩             | 按队列积压扩，可独立配大内存             |

把 PDF 解析塞进 HTTP 请求是最常见的架构错误：连接超时、内存爆掉、无法重试。
所以**所有超过 2 秒的工作都进队列**。

### 2.2 单库多租户（shared schema + RLS）

三种多租户方案对比：

| 方案                        | 隔离性            | 成本               | 迁移复杂度        | 适用                |
| --------------------------- | ----------------- | ------------------ | ----------------- | ------------------- |
| 每租户独立库                | 最强              | 最高（连接数爆炸） | 极难              | < 100 个大客户      |
| 每租户独立 schema           | 强                | 中                 | 难（schema 漂移） | 数百租户            |
| **共享 schema + tenant_id** | 中（靠 RLS 兜底） | 最低               | 易（一次迁移）    | **数千~数十万租户** |

选第三种，因为：

- 我们面向长尾 SaaS 客户，租户数量可能上万，独立库/schema 运维不动
- Postgres RLS 提供了**数据库层**的强制隔离，不依赖应用代码自觉
- 成本核算、跨租户运维（账单汇总）在单库内是普通 SQL

代价与缓解：

- **热点租户**：超大租户走「专用分片」——按 `tenant_id` 哈希分库，路由层切换（M4 之后再做）
- **噪声邻居**：配额 + 限流 + 连接池隔离（每租户最多占 X 个连接）
- **误删风险**：软删除 + 审计 + 定期 PITR 演练

### 2.3 为什么不用 NestJS

最初考虑 NestJS（生态成熟、DI 完整），最终选 **Fastify + 显式模块组合**：

| 因素     | NestJS                                       | Fastify               |
| -------- | -------------------------------------------- | --------------------- |
| ESM 支持 | 依赖 `reflect-metadata` + 装饰器，ESM 下坑多 | 原生 ESM 友好         |
| 性能     | 中等（基于 Fastify，但有额外开销）           | 最快之一              |
| 类型推导 | 装饰器元数据，IDE 跳转弱                     | Zod schema 直接推类型 |
| 学习成本 | 高（DI/模块/装饰器一套）                     | 低（就是函数）        |
| 可控性   | 框架约定强，定制要绕                         | 完全可控              |

在 monorepo + 全 ESM + Zod 统一校验的前提下，NestJS 的收益（DI 容器）抵不过成本。
我们用**显式依赖注入**：`buildServer({ deps })` 把依赖传进去，测试时传 mock，比 DI 容器更透明。

### 2.4 内部包导出 TS 源码

`@orbit/*` 包的 `exports` 指向 `./src/index.ts`，而不是 `dist/`。

- **好处**：改一个包，所有消费方立刻看到类型变化；不用 `watch` 编译链；IDE 跳转到源码
- **代价**：消费方必须能编译 TS（API 用 tsup 打包时 `noExternal: [/^@orbit\//]` 打进 bundle；Next.js 用 `transpilePackages`）
- **生产**：`tsup` 把内部包内联进最终产物，部署物仍是纯 JS

这避免了 monorepo 里最烦的「改 A 包 → 必须 build → 才能 typecheck B 包」的循环。

## 3. 关键数据流

### 3.1 文档入库（异步）

```
POST /v1/knowledge-bases/:id/documents   (multipart)
  │
  ├─ 1. 校验配额（kbBytes）
  ├─ 2. 算 sha256，查重（同 KB 内相同 checksum 直接返回已有文档）
  ├─ 3. 上传到 S3：tenants/{tenantId}/kb/{kbId}/{docId}/original.{ext}
  ├─ 4. INSERT documents (status=PENDING)
  ├─ 5. 入队 document-ingest { documentId, tenantId }
  └─ 6. 202 Accepted + { documentId }

worker: document-ingest
  ├─ 1. UPDATE status=PROCESSING
  ├─ 2. 从 S3 下载 → 按 mimeType 选解析器（pdf/docx/md/html/txt）
  ├─ 3. normalizeText() 清洗
  ├─ 4. chunkDocument() 切分（策略来自 KB 配置）
  ├─ 5. 批量嵌入（每批 64 条，失败重试 3 次，指数退避）
  ├─ 6. 事务内批量 INSERT document_chunks（含 embedding）
  ├─ 7. UPDATE documents (status=READY, indexedAt, tokenCount)
  ├─ 8. 计费：写入 usage_events (EMBEDDING_TOKENS)
  └─ 9. 触发 Webhook document.indexed
```

失败处理：任一步抛错 → `status=FAILED` + `errorMessage`，BullMQ 自动重试 3 次（指数退避）；
三次都失败进死信队列，控制台显示「重新处理」按钮（重跑同一条链路，幂等：先删旧 chunks 再写）。

### 3.2 对话（流式）

```
POST /v1/chat  { messages, route, knowledgeBaseIds, stream: true }
  │
  ├─ 1. 鉴权 + 租户上下文（withTenant）
  ├─ 2. 配额预检（本月 token 用量 < 上限，否则 402）
  ├─ 3. 若有 knowledgeBaseIds：
  │      ├─ gateway.embed('embed', [query])       ← 向量化查询
  │      ├─ 向量检索 topK=30（HNSW，ef_search=100）
  │      ├─ 关键词检索 topK=30（tsvector GIN）
  │      ├─ RRF 融合 → 取 top 8
  │      ├─ dedupeChunks() 去重
  │      └─ selectWithinBudget(chunks, 6000 tokens)
  ├─ 4. 拼 prompt（RAG_SYSTEM_PROMPT + context）
  ├─ 5. INSERT runs (status=RUNNING) + conversations/messages
  ├─ 6. gateway.stream('smart', ...) → SSE 逐 token 下发
  │      event: start   { runId, messageId }
  │      event: token   { delta }
  │      event: citations { [...] }   ← 先于正文发送，前端可预渲染
  │      event: usage   { inputTokens, outputTokens }
  │      event: done
  ├─ 7. 落库 assistant message（含 citations）
  └─ 8. 计费：usage_events (LLM_INPUT_TOKENS / LLM_OUTPUT_TOKENS) + runs.costUsd
```

**为什么 citations 先发**：前端可以先把「引用来源」渲染出来，用户边读答案边看到出处，
体感更快，也更容易建立信任。

**流中断的处理**：如果上游在吐了一半时断开，不重试（会产生重复内容），
而是发送 `event: error`，前端提示「回答中断，点击重试」。已消耗的 token 照常计费（成本已发生）。

### 3.3 Agent 运行

```
POST /v1/runs { agentId, input, idempotencyKey }
  │
  ├─ 1. 幂等检查：runs 表 @@unique([tenantId, idempotencyKey])，命中则直接返回已有 run
  ├─ 2. 读取 Agent.activeVersionId → 冻结图定义（运行中改 Agent 不影响在途 run）
  ├─ 3. INSERT runs (status=QUEUED)
  ├─ 4. 入队 agent-run
  └─ 5. 202 + { runId }

worker: agent-run
  └─ 执行引擎（见 §5）：拓扑遍历，每步写 run_steps
```

## 4. 数据模型要点

完整定义见 `packages/db/prisma/schema.prisma`。这里只讲设计决策。

### 4.1 金额用 Decimal，绝不用 Float

```prisma
costUsd Decimal @db.Decimal(18, 6)
```
单次调用成本可能小到 $0.000003，Float 在累加几万次后会出现可见误差，而这是要给客户开票的数字。
6 位小数足够（$0.000001 精度），18 位总长度覆盖到 $9999 亿。

### 4.2 用量是「追加写事实表 + 日汇总」

```
usage_events (append-only, 幂等键去重)
    │ 每小时 rollup
    ▼
usage_daily (tenant × project × kind × day)
    │ 查询
    ▼
仪表盘 / 配额校验 / 出账
```

- 事实表带 `idempotencyKey`（run_step 维度），worker 重试不会重复计费
- 汇总表让仪表盘查询从「扫百万行」变成「读几十行」
- 事实表被触发器保护：`UPDATE/DELETE` 直接抛错（合规要求）

### 4.3 Agent 版本不可变

`AgentVersion` 发布后不可修改，`Agent.activeVersionId` 指向当前版本。
在途 run 通过 `Run.agentVersionId` 锁定当时用的版本 —— **保证可复现**。
这是「出了事故能查」的前提：同一个 runId 永远对应同一份图定义和提示词。

### 4.4 软删除与保留期

- `Tenant.deletedAt` / `Project.status=ARCHIVED`：软删除，30 天后物理清理
- 文档按 `Plan.limits.retentionDays` 定期清理（FREE 7 天，TEAM 365 天）
- 审计日志永久保留（合规），但可按租户导出后归档

## 5. Agent 执行引擎

图定义（存在 `AgentVersion.graph`）：

```json
{
  "entry": "retrieve",
  "nodes": [
    { "id": "retrieve", "type": "retrieve", "config": { "knowledgeBaseId": "...", "topK": 6 } },
    { "id": "plan", "type": "llm", "config": { "route": "fast" } },
    { "id": "search", "type": "tool", "config": { "toolId": "..." } },
    { "id": "check", "type": "condition", "config": { "expr": "steps.plan.confidence > 0.7" } },
    { "id": "answer", "type": "llm", "config": { "route": "smart" } },
    { "id": "review", "type": "approval", "config": { "channel": "email" } }
  ],
  "edges": [
    { "from": "retrieve", "to": "plan" },
    { "from": "plan", "to": "search" },
    { "from": "search", "to": "check" },
    { "from": "check", "to": "answer", "when": "true" },
    { "from": "check", "to": "search", "when": "false", "maxIterations": 3 }
  ]
}
```

执行规则：

1. 从 `entry` 开始，按边遍历（DFS 语义，单活跃分支 —— 不做并行，避免复杂度失控）
2. 每个节点执行前写 `run_steps(status=RUNNING)`，执行后更新为 `SUCCEEDED/FAILED`
3. `maxIterations` 防止死循环（默认 3，全局 `config.maxSteps` 默认 20）
4. `approval` 节点：`run.status=AWAITING_APPROVAL`，worker 退出；审批通过后重新入队继续
5. 任一步失败 → `run.status=FAILED` + 已执行步骤保留（便于排障），支持从失败步重试

**为什么不做并行分支**：并行会让状态机、成本归因、错误语义都变复杂，而 90% 的业务场景是线性的。
需要并行时用「一个节点内部并行调多个工具」，而不是图层面并行。

## 6. 可观测性

| 层       | 手段                                                                    |
| -------- | ----------------------------------------------------------------------- |
| 请求     | 每请求 `requestId`，透传到日志、错误响应、run.traceId                   |
| 运行     | `runs` + `run_steps` 记录每步输入输出、模型、token、成本、耗时          |
| 模型调用 | `onCall` 钩子 → 结构化日志（provider/model/attempt/latency/cost/error） |
| 指标     | Prometheus：请求 P50/P95/P99、队列积压、网关错误率、每租户 token 速率   |
| 追踪     | OpenTelemetry（可选，`OTEL_EXPORTER_OTLP_ENDPOINT` 未配置则不上报）     |
| 告警     | 错误率 > 1%、队列积压 > 1000、单租户小时成本 > 阈值、上游 429 比例 > 5% |

**日志原则**：绝不打印 prompt 全文（可能含用户隐私）与密钥；需要排障时打印
`hash(prompt)` + 长度 + 前 50 字符（脱敏后），并受 `LOG_LEVEL=debug` 控制。

## 7. 安全边界

```
外网
 │
 ├─ TLS 终止（CDN / ALB）
 ├─ WAF + 限流（IP 维度）
 │
 ├─ apps/api
 │   ├─ 鉴权（JWT / API Key）→ request.auth
 │   ├─ 租户解析 + membership 校验 → request.tenantId
 │   ├─ 角色校验（requireRole）→ 权限
 │   ├─ Zod 入参校验 → 拒绝畸形请求
 │   └─ withTenant() → Postgres RLS 兜底
 │
 ├─ 数据层
 │   ├─ RLS：任何跨租户读写直接报错
 │   ├─ BYO 密钥：AES-256-GCM 信封加密，AAD 绑定 tenant+purpose
 │   └─ 审计：所有写操作记 audit_logs（append-only）
 │
 └─ 出站
     ├─ 工具调用：域名白名单（防 SSRF）
     └─ Webhook：HMAC 签名 + 重试 + 死信
```

详见 `06-security-and-compliance.md`。

## 8. 技术选型总表

| 层          | 选择                     | 理由                                               | 备选与否决原因                           |
| ----------- | ------------------------ | -------------------------------------------------- | ---------------------------------------- |
| 包管理      | pnpm + Turborepo         | 磁盘高效、workspace 协议、增量构建                 | npm workspaces（慢）、Nx（重）           |
| 语言        | TypeScript 5.9 strict    | 前后端同语言，类型即文档                           | —                                        |
| Web 框架    | Next.js 15 App Router    | RSC 减少客户端 JS、生态最好                        | Remix（生态小）、Vite SPA（无 SSR）      |
| API 框架    | Fastify 5                | 最快、ESM 友好、插件模型清晰                       | NestJS（装饰器+ESM 坑）、Hono（生态弱）  |
| ORM         | Prisma 6                 | 类型安全、迁移工具成熟                             | Drizzle（迁移弱）、TypeORM（类型弱）     |
| 数据库      | PostgreSQL 16 + pgvector | 一个库解决关系+向量+全文，少一个组件就少一个故障点 | 专用向量库（多一套运维，万级租户不划算） |
| 缓存/队列   | Redis 7 + BullMQ         | 队列语义完整（重试/延迟/优先级/死信）              | SQS（云锁定）、pg-boss（吞吐低）         |
| 对象存储    | S3 兼容（MinIO 本地）    | 无厂商锁定，本地可跑                               | —                                        |
| 校验        | Zod                      | 运行时+编译期同一份定义，能生成 OpenAPI            | Yup（类型弱）、io-ts（难用）             |
| 样式        | Tailwind v4 + 手写组件   | 无运行时、可定制、无锁定                           | MUI/AntD（重、难改）                     |
| 测试        | Vitest + Testcontainers  | 快、ESM 原生、真 DB 集成测试                       | Jest（ESM 坑）                           |
| Lint/Format | Biome                    | 一个工具替代 ESLint+Prettier，快 10x               | ESLint（配置地狱）                       |
| 鉴权        | jose（JWT）+ argon2id    | 标准、无状态、可审计                               | NextAuth（耦合框架）、Passport（重）     |

## 9. 扩展性设计

**当前架构能撑到多少？**（单 Region，PG 16 主从）

| 指标          | 估算上限    | 瓶颈点           | 突破方式                        |
| ------------- | ----------- | ---------------- | ------------------------------- |
| API QPS       | ~5,000      | PG 连接数        | 加只读副本、连接池（PgBouncer） |
| 租户数        | ~50,000     | usage_daily 行数 | 按租户分片                      |
| 文档 chunk 数 | ~50,000,000 | HNSW 索引内存    | 分片 + 按租户部分索引           |
| 并发 run      | ~2,000      | worker 数量      | 水平扩 worker（无状态）         |
| 月 token 量   | ~100 亿     | 上游配额         | 多供应商 + BYO                  |

**明确的扩展路径**（不做过度设计，但留好接口）：

1. 队列积压 → 加 worker（无状态，直接扩）
2. PG 读压力 → 读副本 + `withTenant` 支持指定只读连接
3. 向量检索变慢 → 按 `tenant_id` 分表 + 每租户部分索引
4. 单库写满 → 按 `tenant_id` 哈希分库（Repository 层已隔离，改动可控）
