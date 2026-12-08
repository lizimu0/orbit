# 项目总览（README）

> 面向第一次接触本项目的人：3 分钟了解这是什么、怎么跑起来、能做什么。

## 这是什么

一个 **AI 原生 SaaS 平台**的服务端与 Web 前端。

企业可以在上面：建知识库、上传文档做 RAG 问答、编排 Agent 流程、
通过 API/SDK 对外集成、按用量计费、管理团队成员与审计日志。

## 技术栈

| 层     | 选型                                              |
| ------ | ------------------------------------------------- |
| 运行时 | Node.js 22 + TypeScript 5.9（strict）             |
| 后端   | Fastify 5 + Zod 类型提供者（显式 DI，无框架魔法） |
| 数据库 | PostgreSQL 16 + pgvector（RLS 多租户隔离）        |
| 队列   | BullMQ + Redis                                    |
| 前端   | Next.js 15 App Router + Tailwind v4               |
| 构建   | pnpm workspaces + Turborepo + tsup                |
| 测试   | Vitest + Playwright（浏览器 E2E）                 |

## 快速开始

```bash
# 1. 装依赖
pnpm install

# 2. 起本地依赖（Postgres + Redis + MinIO + Mailpit）
docker compose up -d

# 3. 复制环境变量并按需修改
cp .env.example .env

# 4. 生成 Prisma Client + 建表 + 种子
pnpm db:generate
pnpm db:migrate
pnpm db:sql
pnpm --filter @orbit/db run seed

# 5. 起服务（api :4000 / web :3000 / worker）
pnpm dev
```

打开 http://localhost:3000 注册账号即可开始。

## 验证

```bash
pnpm test              # 1264 个单元测试（由 pnpm check:doc-numbers 核对）
pnpm typecheck         # 12 个包的类型检查
pnpm lint              # biome（只读，有问题会失败）
pnpm build             # 4 个产物

# 集成验证（起真实服务，跑真实代码路径）
pnpm --filter @orbit/db run verify:db          # 33 项：RLS / 索引 / 约束
pnpm --filter @orbit/api run verify:chat       # 13 项：SSE 问答链路
pnpm --filter @orbit/sdk run verify:sdk        # 17 项：SDK 契约
pnpm --filter @orbit/worker run verify:agent   # 16 项：Agent 图执行
pnpm --filter @orbit/worker run verify:approval # 20 项：审批挂起与恢复
pnpm --filter @orbit/worker run verify:tool    # 26 项：HTTP 工具 + SSRF
pnpm verify:browser                            # 32 项：真实 Chrome E2E

# 部署后冒烟测试（生产环境跑，5 分钟验证环境是否可用）
pnpm smoke --api https://api.example.com
```

## 目录结构

```
apps/
  api/       Fastify 服务：REST + SSE，68 个路由
  worker/    BullMQ 消费者：文档处理 / Agent / Webhook / 汇总 / 出账
  web/       Next.js 前端：24 个页面

packages/
  config/    环境变量校验（fail-fast）+ 常量
  contracts/ 前后端共享的 Zod schema（唯一契约来源）
  crypto/    AES-256-GCM 信封加密 + 哈希
  db/        Prisma schema + 迁移 SQL + 计费计算
  llm/       模型网关：多供应商、重试、降级、成本
  rag/       切分、解析、混合检索（向量 + 关键词 + trigram）
  sdk/       对外 TypeScript SDK
  storage/   对象存储（本地 / 内存 / S3）
  ui/        设计系统组件

docs/        11 份文档（架构 / ADR / 计费 / 安全 / 部署 / 交付状态 / 压测报告）
e2e/         浏览器 E2E 脚本
```

## 已实现的功能

| 模块     | 说明                                               |
| -------- | -------------------------------------------------- |
| 认证     | 邮箱密码（argon2id）、JWT 轮换、httpOnly cookie    |
| 多租户   | RLS 强制隔离、4 级角色、邀请加入                   |
| 知识库   | 文档上传 → 解析 → 切分 → 嵌入 → 索引 → 混合检索    |
| 对话     | SSE 流式、引用溯源、检索降级提示                   |
| Agent    | 图编排（6 种节点）、版本不可变、审批挂起恢复       |
| 对外集成 | API Key（scope 授权）、Webhook（签名 + 重试）、SDK |
| 计费     | 按调用时刻定价、BYO 不重复收费、配额、账单生成     |
| 审计     | 11 类操作留痕、脱敏、CSV 导出（防注入）            |

## 重要：验证状态

哪些检查每次推送都会跑、哪些是一次性本地记录，写在
[`docs/09-delivery-status.md`](docs/09-delivery-status.md)。
当前共 1264 单测 + 125 项集成验证 + 32 项浏览器 E2E。

CI 会跑单元测试、类型检查、lint、不变量、构建、六个 verify 脚本、浏览器 E2E，
以及生产 compose 启动到 `/readyz`。其中 `verify:db` 用的是 PGlite，
不是每次都连一台真实 PostgreSQL。

仍然不能当成生产承诺的（详见 docs/09 与 [`docs/10-load-testing.md`](docs/10-load-testing.md)）：

- 生产级压力测试（2 vCPU 单机基准与 2 万条向量检索已初测，见 `docs/10`；10 万条以上、PgBouncer、LLM/Worker 并发仍未实测）
- Stripe 收款（`BILLING_MODE=stripe` 不会调用 Stripe）
- SSO，以及 GDPR 的数据导出和整租户删除
- 多副本多机部署尚未实测（生产对象存储已默认 `STORAGE_DRIVER=s3`，缺配置启动即失败；单机 `local` 需显式 `STORAGE_LOCAL_SHARED=true`）
- Redis 中断期间的配额：限流和 token 预扣会降级放行，并发可能超出套餐（`runsPerMonth` 已改由数据库事务锁保护）

## 文档索引

| 文档                                                             | 内容                                    |
| ---------------------------------------------------------------- | --------------------------------------- |
| [01-vision](docs/01-vision.md)                                   | 产品定位与目标用户                      |
| [02-architecture](docs/02-architecture.md)                       | 系统架构与关键流程                      |
| [02b-adr](docs/02b-adr.md)                                       | 13 条技术选型决策记录                   |
| [03-roadmap](docs/03-roadmap.md)                                 | 里程碑规划                              |
| [04-llm-gateway-and-rag](docs/04-llm-gateway-and-rag.md)         | 模型网关与检索实现细节                  |
| [05-billing-and-metering](docs/05-billing-and-metering.md)       | 计费模型与已知缺陷                      |
| [06-security-and-compliance](docs/06-security-and-compliance.md) | 威胁模型与防护                          |
| [07-engineering-standards](docs/07-engineering-standards.md)     | 代码规范与已知技术债                    |
| [08-deployment](docs/08-deployment.md)                           | 生产部署指南                            |
| [09-delivery-status](docs/09-delivery-status.md)                 | **交付状态：验证了什么、没验证什么**    |
| [10-load-testing](docs/10-load-testing.md)                       | 压测报告（`bench/` 可复现）与发现的问题 |

## 项目取舍

这个项目**有意不做**的事（避免误解）：

- 移动端 App
- 自研模型推理（只用第三方 API）
- 多区域部署
- 细粒度 RBAC（当前 4 个固定角色）
- Agent 图的可视化拖拽画布（当前通过 API 定义）
- 插件市场

## 许可

内部项目，未指定开源许可。
