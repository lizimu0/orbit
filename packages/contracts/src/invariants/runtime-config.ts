import { findMatches, type Invariant, lineAt, type Violation } from './framework.js';

/**
 * 运行时配置类不变量。
 *
 * 这几条的共同点：**两处配置"看起来一致"、实际解析出不同结果**，
 * 或**某个开关的组合产生了一个没人预料到的必然失败**。
 *
 * 它们的危险在于：
 *   · 单测不覆盖（要起真实进程/真实 Redis 才暴露）
 *   · 类型检查不覆盖（两边都能编译）
 *   · 本地复现要恰好用 `pnpm dev`（各包 cwd 不同）才看得见
 *
 * 两条都是实际跑起来才发现的（2026-11-29 首次 `pnpm dev` 全链路验证）。
 */

// ---------------------------------------------------------------------------
// 存储目录不能依赖 cwd
// ---------------------------------------------------------------------------

/**
 * 不变量：对象存储目录必须来自共享解析函数，不能用 `process.cwd()`。
 *
 * ── 实测踩到的 ──
 *
 *   api 与 worker 各自写 `process.env.STORAGE_DIR ?? join(process.cwd(), '.data', 'storage')`。
 *   两处字符级一致，评审时怎么读都觉得"共用同一个目录"。
 *
 *   但 `pnpm dev` 经 turbo 启动时 cwd 分别是 `apps/api` 与 `apps/worker`：
 *     API  写入 `apps/api/.data/storage/...`
 *     worker 读 `apps/worker/.data/storage/...`  → 找不到
 *
 *   实际症状：上传返回 202、worker 三轮重试全失败、文档永久 FAILED，
 *   错误文案还提示"可能已被清理，或 API 与 worker 的存储驱动配置不一致"——
 *   而配置本身确实一致，错的是**目录解析基准**。
 *
 *   生产容器里两边 cwd 恰好都是 `/app`，所以这个 bug 只在本地开发复现，
 *   而本地开发恰恰是最常走的那条路径。
 */
export const storageDirMustNotUseCwd: Invariant = {
  name: '对象存储目录不能用 process.cwd() 解析',
  why:
    'api 与 worker 在 pnpm dev 下 cwd 不同（apps/api vs apps/worker），' +
    '同一个表达式会算出两个目录 → 上传成功但入库永远找不到文件',
  files: ['apps/api/src/lib/storage.ts', 'apps/worker/src/processors/document-ingest.ts'],
  check(file, source): Violation[] {
    const out: Violation[] = [];
    for (const m of findMatches(source, /process\.cwd\(\)/)) {
      // `.data` 与 cwd 出现在同一处 = 存储目录解析，必须改用 resolveStorageDir
      const around = source.slice(Math.max(0, m.index - 200), m.index + 200);
      if (!around.includes('.data')) continue;
      out.push({
        file,
        line: m.line,
        snippet: lineAt(source, m.line),
        reason:
          '用 process.cwd() 拼存储目录：' +
          'pnpm dev 下 api/worker 的 cwd 分别是 apps/api 与 apps/worker，' +
          '会算出两个目录（应改用 @orbit/config 的 resolveStorageDir）',
      });
    }
    return out;
  },
};

/**
 * 不变量：两边必须调用同一个解析函数。
 *
 * 只禁止 cwd 是不够的 —— 有人可以给 API 写 `join(__dirname, '../../../.data/storage')`、
 * 给 worker 写另一个相对深度，表达式不同但"都相对源码位置"，同样会漂移。
 * 这条强制两处都出现 `resolveStorageDir(`。
 */
export const storageDirMustBeResolvedCentrally: Invariant = {
  name: 'api 与 worker 必须共用 resolveStorageDir',
  why:
    '两边各自拼目录（即使都相对源码位置）深度稍有不同就会漂移，' +
    '必须由 @orbit/config 单点解析，任何一方不得自己拼',
  files: ['apps/api/src/lib/storage.ts', 'apps/worker/src/processors/document-ingest.ts'],
  check(file, source): Violation[] {
    const out: Violation[] = [];
    /**
     * `storageOptionsFromEnv()`（@orbit/config）内部零参数调用 resolveStorageDir，
     * 并把 api 与 worker 的整份存储构造参数收口到一处 —— 比单独共用目录更强，同样满足。
     */
    if (!source.includes('resolveStorageDir(') && !source.includes('storageOptionsFromEnv(')) {
      out.push({
        file,
        line: 1,
        snippet: '(missing resolveStorageDir)',
        reason: '没有使用 @orbit/config 的 resolveStorageDir —— 存储目录又变成进程各自决定',
      });
      return out;
    }

    /**
     * ⚠️ **不能把 `import.meta.url` 传进去（第一版就是这么写错的）。**
     *
     *   第一版 `resolveStorageDir(import.meta.url)` 让调用方决定基准：
     *     · `apps/api/src/lib`     上溯 3 层 → `apps/`
     *     · `apps/worker/src/processors` 上溯 3 层 → `apps/`
     *   两者**碰巧**都是 `apps/`，于是入库跑通、但目录位置错了。
     *   这属于"靠巧合正确"—— 移动任一目录层级就会再次错位，
     *   而症状又是"上传成功、入库找不到文件"那一套。
     *
     *   正确形态：由 `@orbit/config` 在模块内部锚定，调用方零参数。
     */
    if (/resolveStorageDir\(\s*import\.meta\.url\s*\)/.test(source)) {
      out.push({
        file,
        line: source.slice(0, source.search(/resolveStorageDir\(\s*import\.meta\.url/)).split('\n')
          .length,
        snippet: 'resolveStorageDir(import.meta.url)',
        reason:
          '传 import.meta.url 让调用方决定基准目录：' +
          'apps/api/src/lib 与 apps/worker/src/processors 上溯 3 层都落到 apps/，' +
          '是"碰巧对齐"，改动目录深度即错位（应由 config 内部锚定，调用方零参数）',
      });
    }
    return out;
  },
};

// ---------------------------------------------------------------------------
// lazyConnect 必须显式 connect
// ---------------------------------------------------------------------------

/**
 * 不变量：`lazyConnect: true` 且 `enableOfflineQueue: false` 的客户端
 * **必须在创建后（或首次命令前）显式调用 `connect()`**。
 *
 * ── 为什么单看一个开关不下结论 ──
 *
 *   `lazyConnect` 单独用没问题：命令会触发建连，后续命令排队等待。
 *   `enableOfflineQueue: false` 单独用也没问题：本来就连着。
 *
 *   **两者一起用**才有这个必然结果：连接未就绪时，命令不排队而是立刻抛
 *   「Stream isn't writeable and enableOfflineQueue options is false」。
 *   于是进程启动后/重连后的**第一条**命令必定失败。
 *
 * ── 实测后果（两处都踩到）──
 *
 *   · api/lib/redis.ts（/readyz）：冷启动第一次探针 503，300ms 后 200。
 *     K8s 上表现为新 Pod 无意义地"未就绪"一轮；Redis 抖动断连后同样假失败一次。
 *
 *   · worker/quota-hold.ts：只在任务结束调用一次 → 释放**必然**失败，
 *     日志「释放配额预扣失败，将等待 TTL 回收」，预扣 token 白占 15 分钟。
 *     小套餐下就是「明明没怎么用却一直 402」。
 *
 *   · api/lib/rate-limit-redis.ts：冷启动第一批请求全部走降级，
 *     限流与配额预扣在这段时间完全不生效（安全影响，不只是可用性）。
 */
export const lazyConnectRequiresExplicitConnect: Invariant = {
  name: 'lazyConnect + 关离线队列必须显式 connect',
  why:
    '两者同时开启时，连接就绪前的命令会立刻抛错而不是排队：' +
    '冷启动/重连后的第一条命令必然失败（探针假失败、配额预扣释放不掉）',
  files: [
    'apps/api/src/lib/redis.ts',
    'apps/api/src/lib/rate-limit-redis.ts',
    'apps/api/src/lib/queue.ts',
    'apps/worker/src/quota-hold.ts',
  ],
  check(file, source): Violation[] {
    const out: Violation[] = [];
    if (!source.includes('lazyConnect: true')) return out;

    /**
     * 必须有「等 ready」而不是只 `connect()`。
     *
     *   ⚠️ 实测：第一版修复只加了 `client.connect().catch(...)` 仍不够 ——
     *   `connect()` 只**发起**建连，Promise 在 ready 时才 resolve；
     *   而 `enableOfflineQueue: false` 下命令的放行判据是 `status === 'ready'`。
     *   于是「connect() + 立刻 eval」继续报 Stream isn't writeable。
     *
     *   正确形态：`if (status !== 'ready') await connect()` 并且
     *   命令前确认已 ready（或调用专门的 getReadyXxx 辅助函数）。
     */
    const hasConnect = /\.connect\(\s*\)/.test(source);
    const waitsForReady =
      /status !== 'ready'/.test(source) ||
      /status === 'ready'\) return/.test(source) ||
      /waitForRedisReady|getReadyRateLimitRedis|readyClient/.test(source);

    if (!hasConnect && !waitsForReady) {
      out.push({
        file,
        line: 1,
        snippet: '(missing .connect() / waitForRedisReady)',
        reason:
          '声明了 lazyConnect: true 却既没 connect() 也没等 ready —— ' +
          '连接永远不会自动建立，依赖它的命令要么必失败要么永远降级',
      });
    } else if (hasConnect && source.includes('enableOfflineQueue: false') && !waitsForReady) {
      // 更强：必须真的等到 ready，不能只发起连接
      out.push({
        file,
        line:
          source.search(/\.connect\(\s*\)/) > 0
            ? source.slice(0, source.search(/\.connect\(\s*\)/)).split('\n').length
            : 1,
        snippet: '(connect() without waiting for ready)',
        reason:
          '只调 connect() 不够：它只发起建连，而关掉离线队列后命令要求 status=ready，' +
          '"connect() + 立刻发命令"仍会被拒（实测：配额预扣依旧释放失败）',
      });
    }

    return out;
  },
};

export const runtimeConfigInvariants: Invariant[] = [
  storageDirMustNotUseCwd,
  storageDirMustBeResolvedCentrally,
  lazyConnectRequiresExplicitConnect,
];
