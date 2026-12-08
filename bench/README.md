# bench/ — 可复现压测

对**真实进程**（`apps/api/dist/main.js`）+ **真实 PostgreSQL 16 / pgvector / Redis** 做压测。
脚本只读写压测数据，不 import 业务代码。结果报告见 [`docs/10-load-testing.md`](../docs/10-load-testing.md)。

| 脚本                  | 场景                                                                                                        |
| --------------------- | ----------------------------------------------------------------------------------------------------------- |
| `setup.mjs`           | 前置：给 demo 租户加 `subscriptions.overrides.rateLimitPerMin`，否则 FREE 套餐 30 次/分钟会让压测只测到 429 |
| `api-load.mjs`        | 关键 API 并发（`/healthz`、`/readyz`、`/v1/projects`、`/v1/knowledge-bases`、`/v1/usage`）                  |
| `pool-exhaustion.mjs` | Prisma 连接池耗尽（用连接串参数把池压到 1~2，再施加远超池大小的并发）                                       |
| `vector-search.mjs`   | 向量检索：≥1 万条 1536 维数据，无索引 / 有 HNSW 索引 / 强制 HNSW 对照，含 recall@10                         |
| `quota-race.mjs`      | 配额扣减并发竞争：`runsPerMonth`（DB 计数）与 `llmTokensPerMonth`（Redis 预占）                             |
| `lib.mjs`             | 公共工具：起停 API、登录、分位数、结果落盘                                                                  |

## 1. 准备环境

需要 PostgreSQL 16 + pgvector ≥ 0.8、Redis 7+、Node 22+、pnpm。

```bash
# 方式 A：docker（推荐）
pnpm infra:up                      # docker-compose.yml 里的 pgvector/pgvector:pg16 + redis

# 方式 B：裸装（Debian/Ubuntu，沙箱里就是这样跑的）
sudo apt-get install -y postgresql-16 postgresql-16-pgvector redis-server
sudo pg_ctlcluster 16 main start && redis-server --daemonize yes --save ''
sudo -u postgres psql -c "create role orbit login superuser password 'orbit_dev_password'" \
                      -c "create database orbit owner orbit"
```

```bash
cp .env.example .env
# .env 里有带空格/尖括号的值，不能直接 `source`；用下面这行导出（或用 direnv / dotenv-cli）
eval "$(grep -vE '^\s*(#|$)' .env.example | sed -E "s/^([A-Z0-9_]+)=(.*)$/export \1='\2'/")"

pnpm install && pnpm db:generate
pnpm --filter @orbit/db migrate:deploy && pnpm db:sql && pnpm db:seed
pnpm turbo run build --filter=@orbit/api
node bench/setup.mjs               # 放开 demo 租户套餐限流（--reset 撤销）
```

**不要启动 worker**：`quota-race` 依赖 run 停留在 QUEUED，worker 会消费 run 并写 usage，改变基线。

## 2. 运行

```bash
node bench/api-load.mjs --duration 15 --connections 10,50
node bench/pool-exhaustion.mjs --pool 2 --pool-timeout 2 --connections 10,100 --duration 10
node bench/pool-exhaustion.mjs --pool 1 --pool-timeout 1 --connections 10,200 --duration 10
node bench/vector-search.mjs --rows 20000 --queries 100 --concurrency 8
node bench/quota-race.mjs --burst 25 --slots 5
```

- 每个脚本自己拉起一个 API 子进程（默认端口 4100~4102，`NODE_ENV=production`），跑完即关；未显式设置 `STORAGE_DRIVER` 时自动注入 `STORAGE_DRIVER=local` 与 `STORAGE_LOCAL_SHARED=true`（与生产默认 S3 的启动检查兼容）。
- 全局 IP 限流通过 `BENCH_GLOBAL_RATE_LIMIT` 放开（默认 1e8）；鉴权 / 路由级限流保持原样。
- 结果写到 `bench/results/<场景>.json`（仓库里提交的是报告引用的那一份原始数据）。
- `vector-search` 结束时删除压测数据，并保证 `document_chunks_embedding_hnsw_idx` 存在（`--keep` 保留数据）。
- `quota-race` 会临时改 demo 租户的 `subscriptions.overrides`，结束时恢复，并删除压测产生的 QUEUED run。
  `POST /v1/runs` 有 60 次/分钟/IP 的路由限流，**两次运行之间至少间隔 1 分钟**，否则会混入 429。

## 3. 注意事项

- 压测机和被测服务在同一台机器上时，autocannon 本身会抢 CPU；结论看**相对**变化，不要直接当成生产容量。
- `vector-search` 用的是随机单位向量：没有聚类结构，是 HNSW 召回的**最坏情况**；真实 embedding 的召回会更高，
  但「规划器是否选择 HNSW」这一结论与数据分布无关。
