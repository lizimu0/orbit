# 生产部署指南

> 本文覆盖「从零到可对外服务」的完整步骤，以及**每一步的真实坑**。
> 写这份文档的目的不是走流程，而是把「只有部署时才会发现」的问题提前暴露。

---

## 0. 先读这一节：上线前的真实状态

| 项                        | 状态                            | 影响                                    |
| ------------------------- | ------------------------------- | --------------------------------------- |
| Dockerfile / 生产 compose | 已配置生产迁移和就绪验证        | CI 从空库构建并启动                     |
| 数据库迁移                | ✅ 独立服务先跑                 | 避免并发迁移冲突                        |
| 优雅关闭超时              | ✅ 已加（api 25s / worker 60s） | 避免编排 SIGKILL 硬中断                 |
| CI 流水线                 | ✅ 已就绪                       | 类型/测试/构建/镜像四道关卡             |
| **限流多实例**            | ✅ **已切 Redis**（含熔断降级） | Redis 不可用时放行，额度暂时不是硬限制  |
| **集成脚本**              | ✅ 六个 verify 已进 CI          | `verify:db` 在 CI 里用 PGlite           |
| **无压测数据**            | ⚠️ 未知                         | 容量规划靠估算                          |
| Stripe 真实计费           | ❌ 未接                         | `BILLING_MODE=stripe` 也不会调用 Stripe |
| **多机对象存储**          | ⚠️ compose 默认共享卷           | 多机必须 `STORAGE_DRIVER=s3`            |

**明确建议**：先按本文跑通「单机 + 托管数据库」。限流已经在 Redis 上。
扩到多台机器之前，api 和 worker 必须共用 S3 兼容存储，不能各自写本地磁盘。

---

## 1. 前置条件

| 依赖       | 版本 | 说明                                                       |
| ---------- | ---- | ---------------------------------------------------------- |
| Docker     | ≥ 24 | 构建与运行                                                 |
| PostgreSQL | 16   | **必须装 pgvector 扩展**                                   |
| Redis      | ≥ 7  | 队列与限流                                                 |
| 对象存储   | —    | **S3 兼容存储（生产默认）**；仅单机时可用共享卷，见 §2.1.1 |

### 关于数据库

生产**强烈建议**用托管 PostgreSQL（RDS / Cloud SQL / Supabase），而不是容器内跑：

- 自动备份与 PITR（容器卷的备份要自己做，容易漏）
- 连接池管理（PgBouncer 或托管服务自带）
- 扩展安装权限（pgvector 需要 `CREATE EXTENSION`，部分托管服务需在控制台开启）

⚠️ **确认 pgvector 已安装**：

```sql
CREATE EXTENSION IF NOT EXISTS vector;
SELECT extversion FROM pg_extension WHERE extname = 'vector';
-- 期望 >= 0.7（HNSW 索引从 0.5 开始支持，0.7+ 更稳定）
```

如果托管服务不允许装扩展，**这个平台跑不起来**——向量检索是核心功能。

---

## 2. 首次部署

### 2.1 准备环境变量

```bash
cp .env.production.example .env.production
```

填写两条指向**同一数据库、不同角色**的连接地址：

| 变量                     | 使用的角色                                  | 用途                          |
| ------------------------ | ------------------------------------------- | ----------------------------- |
| `MIGRATION_DATABASE_URL` | 表 owner / 迁移账号（可建表、改 schema）    | `migrate deploy`、`sql:apply` |
| `DATABASE_URL`           | **非特权角色**（`NOSUPERUSER NOBYPASSRLS`） | API 与 Worker 的运行时连接    |

> ⚠️ **这两个变量的语义曾经在文档与 `docker-compose.prod.yml` 里完全相反。**
>
> 早期文档把 `DATABASE_URL` 描述成「迁移账号」，而 compose 把它当运行时用。
> 按文档填写 `.env.production` 的人，会把 **owner 账号交给 API** ——
> RLS 静默失效，多租户隔离形同虚设，且**没有任何报错**。
>
> 现在三处（本文档 / `docker-compose.prod.yml` / `.env.production.example`）
> 统一为上表的语义。改动这三个文件时必须同步检查彼此。

代码侧：`packages/db/src/index.ts` 读 `RUNTIME_DATABASE_URL`（compose 里它的值等于
`DATABASE_URL`），这样既能用非特权连接，又不受 Prisma 只认 `DATABASE_URL` 的限制。

迁移账号负责建表、装扩展、写 RLS 策略，并在首次 `sql:apply` 时**自动创建运行时角色**并授权（见 `packages/db/src/runtime-role.ts`）。

> ⚠️ **`DATABASE_URL` 必须是非特权角色，这不是可选项。**
>
> 超级用户和 `BYPASSRLS` 角色可绕过 RLS。项目对租户表启用了 `FORCE ROW LEVEL SECURITY`，
> 普通 owner 也会受到策略约束，但 owner 有权修改或关闭策略。运行时只授予业务所需的数据访问权限。
>
> 应用已对此做强制校验：**生产环境（`NODE_ENV=production`）缺少 `RUNTIME_DATABASE_URL` 时启动即失败**，
> 而不是静默降级成超级用户连接。这类漏洞最危险之处就是「看起来一切正常」。

托管数据库可提前手工创建运行账号，由迁移账号授予表访问权限。运行账号密码应由数据库管理员轮换。

已有数据库卷的初始化账号保持原值。通过 `db push` 或旧版脚本建表的数据库需要先备份，并核对当前结构与基线迁移一致，然后在同一数据库用迁移账号执行 `prisma migrate resolve --applied 20261127000000_init`。空库由 `migrate deploy` 自动应用基线。

### 2.1.1 对象存储（决定能否多副本部署）

API 收到上传后把文件写进对象存储，**由 worker 读出来解析**。两者必须看到同一份对象：

| `STORAGE_DRIVER`     | 适用拓扑                                   | 生产环境要求                                                                                                                |
| -------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `s3`（**生产默认**） | 任意：多机、多副本、滚动更新               | 必须注入 `S3_ENDPOINT` / `S3_BUCKET` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`；缺失或仍是 `CHANGE_ME` → **启动即失败** |
| `local`              | **单机**，所有 api / worker 挂同一个持久卷 | 必须同时设置 `STORAGE_LOCAL_SHARED=true`（显式声明共享卷），否则**启动即失败**                                              |
| `memory`             | 仅测试                                     | **生产禁止**                                                                                                                |

支持 AWS S3、Cloudflare R2、MinIO 等 S3 兼容服务（SigV4 直连，无需 AWS SDK）。
自建 MinIO 一般需要 `S3_FORCE_PATH_STYLE=true`。桶应设为**私有**（不公开读）。

`docker-compose.prod.yml` 是单机拓扑：`app-storage` 命名卷同时挂给 api 与 worker，
所以可以选 `local`：

```bash
# .env.production（仅单机部署）
STORAGE_DRIVER=local
STORAGE_LOCAL_SHARED=true
```

> ⚠️ **为什么生产默认不再是 `local`**
>
> `local` 驱动写的是**当前容器所在机器**的磁盘。单机 compose 下碰巧能用（命名卷共享），
> 但一旦把 api / worker 拆到多台机器（Swarm / K8s / 多台 compose），
> worker 只会得到「对象存储中找不到文件」，文档永远 `FAILED` —— 而健康检查全绿。
>
> 早期 compose 甚至**不把 `STORAGE_DRIVER` 与 `S3_*` 传进容器**：
> 在 `.env.production` 里认真填好的 S3 配置不生效，进程按缺省 `local` 写本地卷。
> 现在缺省是 `s3`，`local` 必须显式声明，配置不完整时 api 与 worker 都在启动阶段退出。

**必须在服务器上生成密钥**，不要在本地生成后传输：

```bash
# JWT 密钥（两个，互不相同）
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"

# 主密钥（32 字节 base64）—— 备份它！
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

⚠️ **`MASTER_ENCRYPTION_KEY` 丢失 = 所有租户的 BYO 密钥与 Webhook 签名密钥永久失效**。
这份密钥必须离线备份（密码管理器 / KMS / 纸质保险柜），且**不能**与数据库备份放在一起
（否则数据库泄露时主密钥也一起泄露，加密就失去意义）。

单机默认使用 `STORAGE_DRIVER=local` 和共享卷。多机部署在 `.env.production` 中设为
`STORAGE_DRIVER=s3`，填写同一组 `S3_ENDPOINT`、`S3_REGION`、`S3_BUCKET`、`S3_ACCESS_KEY_ID`
和 `S3_SECRET_ACCESS_KEY`。按存储服务选择 `S3_FORCE_PATH_STYLE`。进程启动时校验配置，
桶是否存在、凭据是否有读写权限还需实际上传并读取一次来确认。切换驱动前需迁移已有对象。

`TRUST_PROXY_HOPS` 默认是 `0`。仅当网络入口限制 API 只能经固定的受控代理链访问时，
才设为实际层数。Web 单独部署，构建时设置 `NEXT_PUBLIC_API_URL` 为浏览器可访问的 API 地址。
Next.js 在构建时将它写入前端产物，更换地址需要重新运行 `pnpm build`。

### 2.2 构建并启动

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build
```

启动顺序由 `depends_on` 保证：

```
postgres(healthy) → migrate(completed) → api / worker
redis(healthy)    →                      api / worker
```

**为什么 migrate 是独立服务**：

1. 多实例同时启动会并发执行迁移 → Prisma 报锁冲突
2. 迁移失败应阻止应用启动，而不是让应用带着不完整 schema 跑
3. 迁移耗时与启动耗时无关，混在一起会让健康检查误判

### 2.3 验证

```bash
# 存活（不查依赖，永远快）
curl -f http://localhost:4000/healthz

# 就绪（查 DB + Redis，失败返回 503）
curl -f http://localhost:4000/readyz

# 接口契约
curl -s http://localhost:4000/openapi.json | head -c 200
```

**两个端点语义不同，不能混用**：

| 端点       | 用途           | 依赖故障时                                                 |
| ---------- | -------------- | ---------------------------------------------------------- |
| `/healthz` | liveness 探针  | **仍返回 200**（否则编排会疯狂重启，把下游故障放大成雪崩） |
| `/readyz`  | readiness 探针 | 返回 503（停止接流量，依赖恢复后自动重新就绪）             |

---

## 2.4 部署后冒烟测试（强烈建议）

启动完成后，**先跑冒烟测试再做任何其他事**。它会在 5 分钟内告诉你环境是否真的可用，
失败时给出具体的修复方向——比逐个手工 curl 快得多。

```bash
# 最小检查（只验证服务活着，无需凭据）
node scripts/smoke-test.mjs --api https://api.orbit.example.com

# 完整检查（推荐：验证认证、业务链路、数据库结构）
SMOKE_EMAIL=admin@yourcompany.com \
SMOKE_PASSWORD='your-password' \
# L3 要查 pg_class / pg_indexes 等系统表，用**迁移账号**（owner 有足够权限）
DATABASE_URL='postgresql://orbit_admin:xxx@postgres:5432/orbit' \
node scripts/smoke-test.mjs --api https://api.orbit.example.com
```

> `SMOKE_EMAIL` 需要是**已注册**的账号。首次部署请先调 `/v1/auth/register` 创建。
> L3 检查需要 `pg` 客户端（`pnpm add -D pg`）。
>
> 注意这里的 `DATABASE_URL` 与 compose 里的含义不同：compose 里它是**运行时**账号，
> 而冒烟测试要读系统表与 RLS 属性，用**迁移账号**更合适。
> 两者都指向同一个数据库，只是角色权限不同。

### 它检查什么

| 层                     | 检查项                                                         | 能发现的问题                                                |
| ---------------------- | -------------------------------------------------------------- | ----------------------------------------------------------- |
| **L1** 无需认证        | `/healthz`、`/readyz`、OpenAPI、安全头、未认证访问、SSE 端点   | 服务没起来、DB/Redis 不通、路由没装载、鉴权失效             |
| **L2** 需账号          | 登录、读项目、读用量、读审计、**SSE 流式问答**                 | 数据库读写失败、RLS 误伤、模型 API key 缺失、SSE 被反代缓冲 |
| **L3** 需 DATABASE_URL | pgvector 版本、**RLS 与 FORCE RLS**、NULL-safe 索引、HNSW 索引 | 迁移 SQL 未执行、多租户隔离失效、向量检索退化为全表扫描     |

### 为什么 L3 的三项特别重要

- **FORCE RLS**：没有它，表 owner（迁移脚本用的账号）会**绕过所有租户隔离策略**。
  应用连的若是 owner 账号，多租户隔离形同虚设——这是最危险的一类部署配置错误。
- **NULL-safe 唯一索引**：缺它时用量汇总会重复累加，直接导致**账单算错**。
- **HNSW 索引**：缺它时向量检索退化为全表扫描，数据量上万后查询会慢到不可用。

### 退出码

- `0`：全部通过（或仅有跳过的检查）
- `1`：有失败项——脚本会打印每项的「修复方向」

---

## 3. 反向代理配置

必须做两件事：**终止 TLS** + **关闭 SSE 缓冲**。

### nginx

```nginx
server {
  listen 443 ssl http2;
  server_name api.orbit.example.com;

  ssl_certificate     /etc/ssl/orbit.crt;
  ssl_certificate_key /etc/ssl/orbit.key;

  # 安全头（应用层也有 helmet，这里再兜一层）
  add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
  add_header X-Content-Type-Options    "nosniff" always;
  add_header X-Frame-Options           "DENY" always;

  location / {
    proxy_pass         http://api:4000;
    proxy_http_version 1.1;
    proxy_set_header   Host              $host;
    proxy_set_header   X-Real-IP         $remote_addr;
    proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header   X-Forwarded-Proto $scheme;

    # ⚠️ SSE 必须关闭缓冲，否则 token 会攒着一次性下发 —— 流式失去意义
    proxy_buffering    off;
    proxy_cache        off;
    proxy_read_timeout 300s;
  }
}
```

> 应用层已设置 `x-accel-buffering: no`，但不同反代认不同的头，
> 保险起见在 nginx 侧也显式 `proxy_buffering off`。

### Caddy（更简单）

```caddyfile
api.orbit.example.com {
  reverse_proxy api:4000 {
    flush_interval -1   # 立即 flush，等价于关闭缓冲
  }
}
```

---

## 4. 上线检查清单

按顺序逐项确认，**任何一项不通过都不要上线**：

### 安全

- [ ] **`RUNTIME_DATABASE_URL` 已配置，且其角色是 `NOSUPERUSER NOBYPASSRLS`**
      验证方式：用该连接执行 `SELECT row_security_active('public.projects')`，必须返回 `t`。
      配错或漏配会导致**多租户隔离失效**——这是本项目最严重的一类配置错误。
- [ ] `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` 各 ≥ 32 字符且互不相同
- [ ] `MASTER_ENCRYPTION_KEY` 已生成并**离线备份**
- [ ] 所有密钥通过环境变量注入，**没有**写进镜像或代码
- [ ] `NODE_ENV=production`（影响错误详情是否对外暴露）
- [ ] `COOKIE_DOMAIN` 与真实域名一致（否则鉴权 cookie 不下发）
- [ ] CORS `CORS_ORIGINS` 只包含真实前端域名
- [ ] 数据库与 Redis **不**对外暴露端口（compose 里已不映射）
- [ ] TLS 已配置，HTTP 自动跳转 HTTPS

### 数据

- [ ] pgvector 扩展已安装且版本 ≥ 0.7
- [ ] `prisma migrate deploy` 成功（不是 `migrate dev`！）
- [ ] `apply-sql.ts` 执行成功（RLS / 索引 / 套餐种子）
- [ ] 数据库自动备份已开启，且**做过一次恢复演练**
- [ ] 对象存储桶权限正确（不公开读）

### 运行

- [ ] `/healthz` 返回 200
- [ ] `/readyz` 返回 200（DB + Redis 都通）
- [ ] worker 日志显示队列已消费
- [ ] 一次真实问答能跑通（含 SSE 流式）
- [ ] 上传一个文档能入库（含嵌入与索引）
- [ ] 账单能生成（`BILLING_MODE=mock` 下验证计算逻辑）

### 可观测

- [ ] 日志输出到 stdout（容器标准做法，由采集器收集）
- [ ] `LOG_LEVEL` 设为 `info`（`debug` 会输出大量细节且可能含敏感信息）
- [ ] 磁盘告警（Postgres 卷 / 对象存储）
- [ ] 队列积压告警（BullMQ 队列长度）

---

## 5. 扩容路径

| 瓶颈       | 信号                   | 做法                    | 前置条件                                   |
| ---------- | ---------------------- | ----------------------- | ------------------------------------------ |
| API QPS    | P95 延迟上升           | 加 `api` 实例           | 限流已在 Redis；跨机需 `STORAGE_DRIVER=s3` |
| 队列积压   | 队列长度持续增长       | 加 `worker` 实例        | 跨机需 `STORAGE_DRIVER=s3`（见 §5.1）      |
| PG 连接数  | `too many connections` | 加 PgBouncer            | 调整 `connection_limit`                    |
| 向量检索慢 | P95 > 300ms            | 提高 `ef_search` / 分片 | 见 docs/02 §9                              |

### 多实例前必须做的事

- **限流**：已在 Redis 上（见 docs/07），无需改动。
- **对象存储**：见下节。

### 5.1 多副本与对象存储

| 部署方式                               | 存储配置                                       | 结果                                            |
| -------------------------------------- | ---------------------------------------------- | ----------------------------------------------- |
| 单机 compose，`--scale api=N worker=M` | `local` + `STORAGE_LOCAL_SHARED=true`，或 `s3` | ✅ 同一主机上的命名卷对所有容器共享             |
| 多机（Swarm / K8s / 多台主机）         | **必须 `s3`**                                  | ✅                                              |
| 多机 + `local`                         | —                                              | ❌ worker 读不到 API 写入的文件；**不要**这样配 |

`STORAGE_LOCAL_SHARED=true` 是**部署者的声明**，代码无法验证两台机器是否真的挂了同一个卷
（例如 NFS / EFS 这类网络文件系统理论上可以，但需要自行保证写入后立即可见、权限一致）。
没有把握时用 `s3`。

从 `local` 迁到 `s3`：把 `STORAGE_DIR`（容器内 `/app/.data/storage`）下的全部文件
按**相同的相对路径**作为对象 key 上传到桶里（如 `aws s3 sync /app/.data/storage s3://<bucket>/`），
再切换 `STORAGE_DRIVER=s3` 并重启 api 与 worker。数据库中的 `storageKey` 不需要改。

---

## 6. 常见故障排查

| 现象                                | 原因                       | 排查                                                                     |
| ----------------------------------- | -------------------------- | ------------------------------------------------------------------------ |
| 容器反复重启                        | `/healthz` 失败            | 看 `docker logs`；多半是端口占用或启动异常                               |
| `/readyz` 一直 503                  | DB 或 Redis 不可达         | 检查网络策略与连接串                                                     |
| 迁移失败                            | schema 与已有数据冲突      | `prisma migrate status` 看状态；**不要**用 `migrate reset`（会删数据）   |
| SSE 不流式                          | 反代缓冲未关               | 确认 `proxy_buffering off` / `flush_interval -1`                         |
| 登录后立刻 401                      | `COOKIE_DOMAIN` 不匹配     | 检查域名与 cookie 配置                                                   |
| 上传文档一直 PENDING                | worker 未启动或队列不通    | `docker logs` worker；检查 `REDIS_URL`                                   |
| 文档 FAILED「对象存储中找不到文件」 | api 与 worker 不共享存储   | 多机部署必须 `STORAGE_DRIVER=s3`（§5.1）                                 |
| 启动报「缺少：S3_ENDPOINT…」        | 生产默认 s3 但未配置       | 配置 S3，或单机时设 `STORAGE_DRIVER=local` + `STORAGE_LOCAL_SHARED=true` |
| 账单金额为 0                        | `model_prices` 未配置      | 检查价格表种子是否写入                                                   |
| BYO 客户仍被收模型费                | `credential_source` 未记录 | 检查调用是否走新版网关（返回 `credentialLabel`）                         |

---

## 7. 回滚

```bash
# 1. 回滚到上一个镜像
docker compose -f docker-compose.prod.yml down
git checkout <上一个 tag>
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build

# 2. 数据库回滚（谨慎）
#    Prisma 不支持自动回滚。需要手工写 down migration，
#    或从备份恢复。所以迁移必须在**有备份的前提下**执行。
```

**迁移纪律**：

- 迁移只做「加法」（加列、加表、加索引），不做破坏性变更
- 删列/改类型分两步：先发兼容版本（新旧字段并存）→ 确认无旧代码读 → 再删
- 每次迁移前确认备份可用

---

## 8. 监控建议（最小集）

| 指标                        | 阈值             | 含义                       |
| --------------------------- | ---------------- | -------------------------- |
| `http_request_duration_p99` | > 8s             | 用户明显感知慢             |
| `http_errors_5xx_ratio`     | > 1%             | 服务端有问题               |
| `queue_length`              | > 1000 持续 5min | worker 不够                |
| `provider_429_ratio`        | > 5%             | 上游限流，需扩容或换供应商 |
| `tenant_hourly_cost`        | 突增 5 倍        | 可能被刷量                 |
| `disk_usage`                | > 80%            | 数据库/存储告警            |

---

## 9. 已知限制（诚实记录）

1. **CI 里的数据库验证用 PGlite**：六个 verify 脚本会在 CI 跑。
   `verify:db` 覆盖 SQL 语义与 RLS，不覆盖真实连接池、锁和并发。
   真实 PostgreSQL 上的一次完整结果记在 `docs/09-delivery-status.md`，那是一次性本地记录。
2. **没有压测数据**：所有容量数字都是估算，第一次真实流量前应做小规模压测。
3. **Redis 中断时限流和配额预扣都放行**：多实例计数已经在 Redis 上，不是各算各的。
   Redis 不可用时请求继续执行，并发可以超出套餐。模型费用已经发生，Stripe 又没收款。
4. **Stripe 未接**：`BILLING_MODE=stripe` 目前不会真的调 Stripe API。
   把账单标成已支付的入口是管理端手工操作。
5. **生产 compose 的对象存储是单机共享卷** `app-storage`。
   两台机器不共享这块磁盘时，API 写入的文件 worker 读不到。多机设置 `STORAGE_DRIVER=s3`。
6. **Web 端的 Next 镜像未包含**：本文只覆盖 api / worker。前端需要单独的
   Next 构建产物（`pnpm --filter @orbit/web build` 后 `next start`），
   或用 Vercel 之类的托管部署。
