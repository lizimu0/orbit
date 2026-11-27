# =============================================================================
# Orbit — 生产镜像
#
# 设计要点（踩过的坑都写在注释里）：
#
# 1. **多阶段 + 分层缓存**：依赖层与源码层分开，改代码不重装依赖。
# 2. **workspace 协议必须保留完整目录**：pnpm 的 `workspace:*` 依赖在
#    `pnpm install` 时需要所有 packages 的 package.json 存在，
#    只 copy 目标 app 会失败（`ERR_PNPM_WORKSPACE_PKG_NOT_FOUND`）。
#    所以先 copy 全部 manifest，再 install，最后 copy 源码。
# 3. **不打进 devDependencies**：`--prod` 会跳过 devDeps，
#    但 tsup/tsc 在 build 阶段需要它们 → 分两个阶段。
# 4. **非 root 用户运行**：容器被攻破时减少影响面。
# 5. **必须带 healthcheck**：编排靠它判断就绪，没有它只能靠猜。
# =============================================================================

# ---------- 基础层 ----------
FROM node:22-alpine AS base
# 构建和非 root 迁移进程使用同一份 Corepack 缓存。
ENV COREPACK_HOME=/opt/corepack
RUN apk add --no-cache openssl libc6-compat \
 && corepack enable && corepack prepare pnpm@11.7.0 --activate \
 && addgroup -g 1001 -S orbit && adduser -S orbit -u 1001 -G orbit
WORKDIR /app

# ---------- 依赖层（只依赖 manifest，改代码时这层命中缓存） ----------
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
# 所有 workspace 的 package.json 都必须存在，否则 pnpm 解析 workspace:* 会失败。
# 用通配逐个复制：目录结构要保持，所以不能合并成一次 COPY。
COPY apps/api/package.json ./apps/api/
COPY apps/worker/package.json ./apps/worker/
COPY apps/web/package.json ./apps/web/
COPY packages/config/package.json ./packages/config/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/crypto/package.json ./packages/crypto/
COPY packages/db/package.json ./packages/db/
COPY packages/llm/package.json ./packages/llm/
COPY packages/rag/package.json ./packages/rag/
COPY packages/sdk/package.json ./packages/sdk/
COPY packages/storage/package.json ./packages/storage/
COPY packages/ui/package.json ./packages/ui/
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

# ---------- 一次性数据库迁移 ----------
FROM deps AS migrator
COPY packages/db/prisma ./packages/db/prisma
COPY packages/db/src/apply-sql.ts packages/db/src/runtime-role.ts ./packages/db/src/
USER orbit
CMD ["sh", "-ec", "pnpm --filter @orbit/db run migrate:deploy && pnpm --filter @orbit/db run sql:apply"]

# ---------- 构建层（含 devDeps，产出 dist） ----------
FROM deps AS builder
COPY . .

# Prisma 生成需要 DATABASE_URL（只是占位，不会真的连库）
ENV DATABASE_URL="postgresql://build:build@localhost:5432/build"
RUN pnpm --filter @orbit/db run generate
# 通过 Node 解析找到 pnpm 虚拟存储中的 Prisma Client。
RUN node -e "const p = require('node:path'); \
  const client = require.resolve('@prisma/client', { paths: [p.resolve('packages/db')] }); \
  const generated = require.resolve('.prisma/client/default', { paths: [p.dirname(client)] }); \
  require('node:fs').cpSync(p.dirname(generated), '/tmp/orbit-prisma-client', { recursive: true });"

# 只构建服务端产物；web 走独立镜像（Next 的产物结构不同）
RUN pnpm --filter @orbit/api run build \
 && pnpm --filter @orbit/worker run build

# ---------- 运行时层 ----------
FROM base AS runner
ENV NODE_ENV=production

# 只装生产依赖，减小体积
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json ./apps/api/
COPY apps/worker/package.json ./apps/worker/
COPY apps/web/package.json ./apps/web/
COPY packages/config/package.json ./packages/config/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/crypto/package.json ./packages/crypto/
COPY packages/db/package.json ./packages/db/
COPY packages/llm/package.json ./packages/llm/
COPY packages/rag/package.json ./packages/rag/
COPY packages/sdk/package.json ./packages/sdk/
COPY packages/storage/package.json ./packages/storage/
COPY packages/ui/package.json ./packages/ui/

RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    PRISMA_SKIP_POSTINSTALL_GENERATE=true pnpm install --frozen-lockfile --prod

# 生产依赖的虚拟存储路径可能随 peerDependencies 变化。
RUN --mount=type=bind,from=builder,source=/tmp/orbit-prisma-client,target=/tmp/orbit-prisma-client \
    node -e "const p = require('node:path'); const fs = require('node:fs'); \
    for (const app of ['apps/api', 'apps/worker']) { \
      const client = require.resolve('@prisma/client', { paths: [p.resolve(app)] }); \
      const output = p.resolve(p.dirname(client), '../../.prisma/client'); \
      fs.cpSync('/tmp/orbit-prisma-client', output, { recursive: true }); \
      if (!new (require(client).PrismaClient)().user) throw Error('Prisma Client unavailable for ' + app); \
    }"
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/apps/worker/dist ./apps/worker/dist

# 非 root 用户
RUN mkdir -p /app/.data/storage && chown -R orbit:orbit /app/.data
USER orbit

# API 与 worker 共用同一镜像，靠 command 区分（减少镜像数量）
ENV API_PORT=4000
EXPOSE 4000

# 健康检查：编排据此判断实例可用性
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.API_PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# 默认跑 API；worker 用 `command: node apps/worker/dist/main.js` 覆盖
CMD ["node", "apps/api/dist/main.js"]
