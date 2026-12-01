# Orbit — 路线图与任务拆解

> 每个里程碑都是**可独立上线、可独立验证**的。不追求一次做完，追求每一步都能交付价值。

---

## 总览

| 里程碑 | 主题         | 交付物                                          | 预估工作量 | 依赖 |
| ------ | ------------ | ----------------------------------------------- | ---------- | ---- |
| **M0** | 地基         | monorepo、DB、RLS、鉴权、项目 CRUD              | 已完成     | —    |
| **M1** | 可用闭环     | 知识库入库、混合检索、Playground 问答（带引用） | 5–7 天     | M0   |
| **M2** | 对外开放     | API Key、REST 完整、SDK、Webhook                | 4–6 天     | M1   |
| **M3** | Agent 运行时 | 编排图、工具（HTTP/MCP）、审批、重放            | 8–10 天    | M2   |
| **M4** | 商业化       | 配额、计费、账单、Stripe                        | 6–8 天     | M2   |
| **M5** | 企业化       | SSO、审计导出、私有化部署、SLA 监控             | 10–15 天   | M4   |

> 单人全职估算。并行开发（api/worker/web 三条线）可压缩约 40%。

---

## M0 — 地基 ✅

**目标**：能注册、能登录、能建项目、数据库有多租户隔离。**没有任何 AI 功能。**

| #     | 任务          | 产出                                                    | 验收                                  |
| ----- | ------------- | ------------------------------------------------------- | ------------------------------------- |
| M0-1  | monorepo 骨架 | pnpm workspace + turbo + tsconfig + biome               | `pnpm install` 成功                   |
| M0-2  | 本地依赖      | docker-compose（PG+pgvector / Redis / MinIO / Mailpit） | `pnpm infra:up` 全部 healthy          |
| M0-3  | 数据模型      | Prisma schema（30 模型）+ SQL（RLS/索引/套餐）          | `prisma validate` 通过，`db:sql` 幂等 |
| M0-4  | 租户上下文    | `withTenant()` / `withBypass()`                         | 越权查询被 RLS 拒绝（有测试）         |
| M0-5  | 鉴权          | 注册/登录/刷新轮换/登出/me                              | refresh 重放检测生效                  |
| M0-6  | 项目 CRUD     | 列表/创建/详情/更新/归档                                | 全部经 `withTenant`                   |
| M0-7  | 前端骨架      | 登录/注册/仪表盘/项目列表                               | 后端未启动时优雅降级                  |
| M0-8  | 契约          | `@orbit/contracts` Zod schema                           | 前后端共用同一份                      |
| M0-9  | 模型网关      | `@orbit/llm`（路由/降级/成本）                          | 单测覆盖降级与重试                    |
| M0-10 | RAG 基础      | `@orbit/rag`（切分 + RRF 融合）                         | 单测覆盖切分边界                      |

---

## M1 — 可用闭环（最有价值的里程碑）

**目标**：上传文档 → 问问题 → 得到带引用的回答。**这是产品的「啊哈时刻」。**

### M1-1 文档上传与解析

| 子任务   | 说明                                                                 |
| -------- | -------------------------------------------------------------------- |
| 上传接口 | `POST /v1/knowledge-bases/:id/documents`（multipart，单文件 ≤ 50MB） |
| 配额校验 | `kbBytes` 累加，超限返回 `QUOTA_EXCEEDED`                            |
| 去重     | sha256 相同 → 直接返回已有文档                                       |
| S3 上传  | key: `tenants/{tid}/kb/{kbId}/{docId}/original.{ext}`                |
| 解析器   | pdf（`pdf-parse`）、docx（`mammoth`）、md/txt/html（原生）、csv      |
| 任务入队 | `document-ingest`，jobId = documentId（防重复入队）                  |

**验收**：上传一份 20 页 PDF，30 秒内 status 从 PENDING → READY，chunk 数合理。

### M1-2 嵌入与索引

| 子任务   | 说明                                                       |
| -------- | ---------------------------------------------------------- |
| 批量嵌入 | 每批 64 条，`gateway.embed('embed', batch)`，失败重试 3 次 |
| 事务写入 | 先删旧 chunk（重跑幂等）→ 批量 INSERT                      |
| 用量计费 | `usage_events(EMBEDDING_TOKENS)`                           |
| 索引验证 | 写入后 `EXPLAIN ANALYZE` 确认走 HNSW                       |

**验收**：1000 个 chunk 的 KB，检索 P95 < 100ms。

### M1-3 混合检索

| 子任务   | 说明                                                                          |
| -------- | ----------------------------------------------------------------------------- |
| 向量路   | `ORDER BY embedding <=> $queryVec LIMIT 30`，`SET LOCAL hnsw.ef_search = 100` |
| 关键词路 | `WHERE content_tsv @@ plainto_tsquery('simple', $q)` + `ts_rank`              |
| 融合     | `reciprocalRankFusion([vector, keyword], k=60)`                               |
| 去重     | `dedupeChunks()`（同文档相邻 chunk Jaccard > 0.9 合并）                       |
| 预算     | `selectWithinBudget(chunks, 6000)`                                            |

**验收**：对「错误码 E4021 怎么解决」这类精确查询，关键词路能召回；对「怎么退款」这类语义查询，向量路能召回。

### M1-4 Playground 问答

| 子任务     | 说明                                              |
| ---------- | ------------------------------------------------- |
| SSE 接口   | `POST /v1/chat`，`stream: true`                   |
| 事件顺序   | start → citations → token* → usage → done         |
| 引用渲染   | 前端显示 `[1][2]`，点击展开原文片段               |
| 会话持久化 | `conversations` + `messages`                      |
| 前端页面   | `/playground`：左侧配置（KB、模型别名），右侧对话 |

**验收**：问一个文档里有答案的问题，回答准确且引用可点击；问文档里没有的，明确说「未提及」。

### M1-5 文档管理 UI

列表（状态徽章、进度）、删除（级联删 chunk + S3 对象）、重新处理（幂等重跑）。

---

## M2 — 对外开放

**目标**：外部系统能接入。

| #    | 任务           | 说明                                                      |
| ---- | -------------- | --------------------------------------------------------- |
| M2-1 | API Key 管理   | 创建（明文只显示一次）、吊销、scopes、`lastUsedAt`        |
| M2-2 | API Key 鉴权   | `Authorization: Bearer orb_sk_...`，SHA-256 查表          |
| M2-3 | OpenAPI 文档   | `/docs`（swagger-ui），从 Zod 自动生成                    |
| M2-4 | TypeScript SDK | `packages/sdk`，`npm i @orbit/sdk`，带重试与类型          |
| M2-5 | Webhook        | 端点管理、HMAC 签名、指数退避重试、死信                   |
| M2-6 | 限流           | 租户级 + Key 级，Redis 滑动窗口                           |
| M2-7 | 错误码统一     | 全链路 `{ error: { code, message, details, requestId } }` |

**验收**：用 curl + SDK 各跑通一次完整问答；Webhook 能在 3 次失败后进死信并告警。

---

## M3 — Agent 运行时

**目标**：不只是问答，能编排多步流程。

| #    | 任务         | 说明                                                |
| ---- | ------------ | --------------------------------------------------- |
| M3-1 | 图定义与校验 | Zod 校验 `graph`，检测环、孤儿节点、入口缺失        |
| M3-2 | 执行引擎     | 拓扑遍历、`maxSteps`、`maxIterations`、失败保留现场 |
| M3-3 | 工具：HTTP   | URL 模板、鉴权引用、域名白名单（防 SSRF）、超时     |
| M3-4 | 工具：MCP    | 接 MCP server，自动发现 tools → 转 ToolDefinition   |
| M3-5 | 工具：内置   | `web_search`、`calculator`、`http_fetch`            |
| M3-6 | 审批节点     | `AWAITING_APPROVAL`，邮件/控制台审批后继续          |
| M3-7 | 版本管理     | 发布/回滚/对比（diff 图定义）                       |
| M3-8 | 重放         | 用历史 run 的版本 + 输入重新执行，对比输出          |
| M3-9 | 运行详情 UI  | 步骤时间线、每步输入输出、token/成本                |

**验收**：搭一个「检索 → 判断置信度 → 低置信度时调用搜索工具 → 再回答」的 Agent，能跑通并看到每步耗时与成本。

---

## M4 — 商业化

| #    | 任务        | 说明                                    |
| ---- | ----------- | --------------------------------------- |
| M4-1 | 配额引擎    | 实时预扣（Redis）+ 日汇总核对，超限 402 |
| M4-2 | 用量仪表盘  | 按项目/模型/Agent 拆解，日/周/月切换    |
| M4-3 | 套餐与订阅  | 升级/降级/取消，`Subscription` 状态机   |
| M4-4 | Stripe 接入 | Checkout、Customer Portal、Webhook 同步 |
| M4-5 | 出账        | 月结账单、明细快照、发票 PDF            |
| M4-6 | 额度告警    | 80% / 100% 触发 Webhook + 邮件          |
| M4-7 | 预算上限    | 项目级月度预算，超限拒绝并给明确错误码  |

**验收**：模拟一个月用量，账单金额与 `usage_events` 汇总一致（误差 < $0.01）。

---

## M5 — 企业化

| #    | 任务         | 说明                                       |
| ---- | ------------ | ------------------------------------------ |
| M5-1 | SSO          | SAML 2.0 / OIDC，JIT 用户创建              |
| M5-2 | SCIM         | 用户/组自动同步                            |
| M5-3 | 审计日志     | 全量写操作 + 导出（CSV/JSON）              |
| M5-4 | 数据保留策略 | 按套餐自动清理，可配置                     |
| M5-5 | 私有化部署   | Helm Chart / docker-compose.prod，离线镜像 |
| M5-6 | 多区域       | 数据驻留（EU / CN / US），租户级路由       |
| M5-7 | SLA 监控     | 可用性看板、状态页、事故流程               |

---

## 建议的开发顺序（并行度）

```
M0 ──┬── M1-1/M1-2 (worker: 解析嵌入) ──┬── M1-3 (检索) ── M1-4 (问答) ── M1-5 (UI)
     └── M1-4 前端先行 (mock 数据)      ┘

M1 ── M2 (API Key/SDK/Webhook) ──┬── M3 (Agent 运行时)
                                 └── M4 (商业化)

M4 ── M5 (企业化)
```

**关键路径**：M1-1 → M1-2 → M1-3 → M1-4。这四步串行，是整个项目最长的依赖链。
建议：M1-4 的前端部分可以先用 mock 数据并行开发，不阻塞。

---

## 风险最高的三个任务

| 任务            | 风险                         | 缓解                                                 |
| --------------- | ---------------------------- | ---------------------------------------------------- |
| M1-2 嵌入批处理 | 大文档（500 页）可能超时/OOM | 分批 + 断点续传（记录已处理页）；单文档上限 200 页   |
| M1-3 混合检索   | 中文分词效果差               | 先用 `simple` + bigram 兜底；M3 接 zhparser 或 ES    |
| M3-2 执行引擎   | 状态机容易出边界 bug         | 先写测试（循环、失败、审批、超时四种路径），再写实现 |

---

## M1 实施进度（实时更新）

| 任务                 | 状态    | 说明                                                              |
| -------------------- | ------- | ----------------------------------------------------------------- |
| M1-1 文档上传与解析  | ✅ 部分 | 支持 txt/md/html/csv/json（**零新增依赖**）；PDF/DOCX 留待下轮    |
| M1-2 嵌入与索引      | ✅      | 流水线骨架已就绪，chunk 入库已改批量 INSERT（CHUNK_INSERT_BATCH） |
| M1-3 混合检索        | ✅      | 三条路（向量/tsvector/trigram）+ RRF 融合，真实 pgvector 验证通过 |
| M1-4 Playground 问答 | ✅      | `POST /v1/chat` SSE 流式 + 引用；前端页面已做，前后端契约已验证   |
| M1-5 文档管理 UI     | ✅      | 知识库列表/创建/上传/状态轮询/删除；文档列表与级联删除            |

### 为什么先做「零依赖格式」

PDF 需要 `pdf-parse`、DOCX 需要 `mammoth`。这两个包质量参差、体积不小，
而 txt/md/html/csv 已能跑通完整用户路径（上传 → 解析 → 切分 → 入库 → 检索 → 问答）。

先用零依赖路径验证架构，再决定是否为 PDF 背依赖包袱——这是有意的取舍，不是偷懒。

### 已验证的关键事实

1. **中文 tsvector 基本不可用**（实测匹配返回 false），trigram 的 ILIKE 是中文检索实际生效的那条路
2. **markdown 切分保留标题路径**，chunk 内容形如 `退款政策 > 时效\n\n七天无理由退货...`，
   这对检索召回与引用可读性帮助很大
3. **向量维度必须在应用层校验**：PostgreSQL 在 typmod 阶段就报错，早于任何 BEFORE INSERT 触发器

### 现存限制

- 单文件 ≤ 50MB；知识库容量上限 500MB 为占位值（未接 Plan.limits.kbBytes）
- chunk 入库已批量化（`INSERT ... SELECT ... FROM (VALUES ...)`，每批 CHUNK_INSERT_BATCH 条）
- 对象存储支持 local / memory / s3（`STORAGE_DRIVER=s3`，SigV4 直连，无需 AWS SDK）
