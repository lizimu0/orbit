/**
 * 种子数据：让 `pnpm bootstrap` 之后立刻有一个能登录、能点的环境。
 *
 * 约定：
 *   - 平台级数据（plans / model_prices）由 prisma/sql/04_plans.sql 负责，这里不重复。
 *   - 演示租户用固定 slug `demo`，重复执行不会重复创建。
 *   - 所有跨租户写入走 withBypass，租户内写入走 withTenant。
 *
 * ⚠️ **生产环境默认拒绝执行（P2）。**
 *
 *   这个脚本会创建一个**已知密码**的账号（`demo@orbit.local` / `orbit-demo-2026`）
 *   并授予它 OWNER。在 production 上误跑一次，就等于在公网留下一个
 *   "用户名密码写在文档里"的入口 —— 而它看起来完全像一个正常租户。
 *
 *   这类事故的常见触发方式：
 *     - 部署脚本里 `pnpm bootstrap` 没区分环境，生产也跑了
 *     - 新同事按 README 的"初始化"步骤在线上执行了一遍
 *     - CI 的某个 job 复用了本地 .env
 *
 *   所以默认拒绝，必须显式设置 `ALLOW_SEED_IN_PRODUCTION=yes` 才能继续。
 *   这个变量名刻意写得"难受"一些 —— 它应该是需要停下来想一秒的操作。
 */

import argon2 from 'argon2';
import { prisma, withBypass, withTenant } from './index.js';

const DEMO = {
  tenantSlug: 'demo',
  tenantName: 'Demo 工作区',
  ownerEmail: 'demo@orbit.local',
  ownerPassword: 'orbit-demo-2026',
  projectSlug: 'default',
  projectName: '默认项目',
};

async function main(): Promise<void> {
  /**
   * ⚠️ 生产环境护栏（放在 main 开头，而不是模块顶层）。
   *
   *   写在模块顶层也能生效，但 import 会被提升 ——
   *   读起来容易误以为"env 还没加载就检查了"。放在真正执行的位置最清晰。
   */
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_SEED_IN_PRODUCTION !== 'yes') {
    console.error(
      '[seed] 拒绝在生产环境执行。\n' +
        '       这会创建一个密码已知（orbit-demo-2026）的 OWNER 账号。\n' +
        '       如果确实需要（例如搭建演示环境），设置 ALLOW_SEED_IN_PRODUCTION=yes 后重试。',
    );
    process.exit(1);
  }

  console.log('[seed] start');

  const passwordHash = await argon2.hash(DEMO.ownerPassword, { type: argon2.argon2id });

  const tenant = await withBypass(async (tx) => {
    const existing = await tx.tenant.findUnique({ where: { slug: DEMO.tenantSlug } });
    if (existing) {
      console.log(`[seed] tenant "${DEMO.tenantSlug}" already exists, reusing`);
      return existing;
    }
    return tx.tenant.create({
      data: {
        slug: DEMO.tenantSlug,
        name: DEMO.tenantName,
        planTier: 'FREE',
        settings: { locale: 'zh-CN', timezone: 'Asia/Shanghai' },
      },
    });
  });

  /**
   * 首位平台管理员。
   *
   * ── 为什么需要它 ──
   *
   * 管理端（/v1/admin/*）要求 `User.isPlatformAdmin = true`，
   * 但没有管理端就无法把任何人设成管理员 —— 鸡生蛋问题。
   * 标准部署的解法是 seed 时预置第一位管理员。
   *
   * ── ⚠️ 安全默认：不指定就不提升 ──
   *
   * 早期版本写成 `PLATFORM_ADMIN_EMAIL ?? DEMO.ownerEmail` ——
   * 也就是**默认把 demo@orbit.local 提升为平台管理员**。
   * 而 demo 账号的密码是文档里公开的 `orbit-demo-2026`。
   *
   * 后果：任何人拿到部署地址就能用已知密码登录，
   * 直接获得全平台最高权限（看所有租户数据、停用租户、改价格）。
   *
   * 现在必须显式指定 PLATFORM_ADMIN_EMAIL 才会提升。
   * 不指定时，管理员需要通过 SQL 手工授予：
   *   UPDATE users SET is_platform_admin = true WHERE email = 'you@example.com';
   * —— 宁可多一步操作，也不能默认留一个公开口令的后门。
   */
  const platformAdminEmail = process.env.PLATFORM_ADMIN_EMAIL?.trim().toLowerCase();

  /**
   * ⚠️ 只有**指定的就是 demo 账号**时才提升它。
   *
   * 早期写成 `Boolean(platformAdminEmail)` —— 只要有值就提升 demo。
   * 后果：运维填 `PLATFORM_ADMIN_EMAIL=ceo@company.com` 时，
   * 被提升的却是密码公开的 `demo@orbit.local`，而真正的 ceo 账号
   * 什么也没发生。这比"不提升"更危险：运维以为配好了，
   * 实际留下一个公开口令的后门管理员。
   *
   * 现在：邮箱不等于 demo 时不提升 demo，改为提示手工授予。
   */
  const isDemoAccountTargeted =
    platformAdminEmail !== undefined && platformAdminEmail === DEMO.ownerEmail.toLowerCase();

  const user = await withBypass(async (tx) =>
    tx.user.upsert({
      where: { email: DEMO.ownerEmail },
      /**
       * ⚠️ **必须主动降权**，不能留空 `update: {}`。
       *
       * 早期写 `update: {}` —— 账号已存在就完全不动它。
       * 后果：上一版 seed 曾把 demo 提升为平台管理员（那是已修复的 bug），
       * 但**升级时不会撤销**：那个错误的 `is_platform_admin = true` 永久留在库里。
       * 而 demo 的密码是文档里公开的 `orbit-demo-2026` ——
       * 等于升级后仍然留着一个公开口令的后门管理员。
       *
       * 现在：只要不是明确指定它当管理员，就把权限改回 false。
       */
      update: isDemoAccountTargeted ? { isPlatformAdmin: true } : { isPlatformAdmin: false },
      create: {
        email: DEMO.ownerEmail,
        name: 'Demo Owner',
        passwordHash,
        emailVerifiedAt: new Date(),
        locale: 'zh-CN',
        // 只有明确把 demo 账号指定为管理员时才提升
        isPlatformAdmin: isDemoAccountTargeted,
      },
    }),
  );

  // 兜底：某些旧库可能因 upsert 的 update 分支未生效而残留权限，这里再确认一次
  if (!isDemoAccountTargeted && user.isPlatformAdmin) {
    await withBypass(async (tx) =>
      tx.user.update({
        where: { id: user.id },
        data: { isPlatformAdmin: false },
      }),
    );
    console.warn(
      '[seed] 已撤销示例账号的平台管理员权限（此前版本的误授予）。\n' +
        '       如需管理员，请用 PLATFORM_ADMIN_EMAIL 显式指定，或通过管理端授予。',
    );
  }

  // 旧部署升级：已有 demo 账号且它是指定目标时补设
  if (isDemoAccountTargeted && !user.isPlatformAdmin) {
    await withBypass(async (tx) =>
      tx.user.update({
        where: { id: user.id },
        data: { isPlatformAdmin: true },
      }),
    );
  }

  // 指定的不是 demo 账号：**不碰 demo 的权限**，只提示如何授予真正的账号
  if (platformAdminEmail && !isDemoAccountTargeted) {
    console.warn(
      `[seed] PLATFORM_ADMIN_EMAIL=${platformAdminEmail} 不是示例账号，seed 不会提升 demo 账号。\n` +
        `       请先确保该用户已注册，然后执行：\n` +
        `       UPDATE users SET is_platform_admin = true WHERE email = '${platformAdminEmail}';`,
    );
  }

  await withBypass(async (tx) =>
    tx.membership.upsert({
      where: { tenantId_userId: { tenantId: tenant.id, userId: user.id } },
      update: { role: 'OWNER', status: 'ACTIVE' },
      create: {
        tenantId: tenant.id,
        userId: user.id,
        role: 'OWNER',
        status: 'ACTIVE',
      },
    }),
  );

  // 订阅占位：FREE 套餐 + 当期时间窗
  const now = new Date();
  const periodEnd = new Date(now);
  periodEnd.setMonth(periodEnd.getMonth() + 1);

  await withBypass(async (tx) =>
    tx.subscription.upsert({
      where: { tenantId: tenant.id },
      update: {},
      create: {
        tenantId: tenant.id,
        planTier: 'FREE',
        status: 'ACTIVE',
        currentPeriodStart: now,
        currentPeriodEnd: periodEnd,
        seats: 2,
        provider: 'mock',
      },
    }),
  );

  await withTenant(tenant.id, async (tx) => {
    const project = await tx.project.upsert({
      where: { tenantId_slug: { tenantId: tenant.id, slug: DEMO.projectSlug } },
      update: {},
      create: {
        tenantId: tenant.id,
        name: DEMO.projectName,
        slug: DEMO.projectSlug,
        description: '种子数据自动创建',
      },
    });

    const kb = await tx.knowledgeBase.findFirst({
      where: { projectId: project.id, name: '产品文档' },
    });
    if (!kb) {
      await tx.knowledgeBase.create({
        data: {
          tenantId: tenant.id,
          projectId: project.id,
          name: '产品文档',
          description: '演示用知识库',
          embeddingModel: 'openai:text-embedding-3-small',
          dimensions: 1536,
        },
      });
    }

    const agent = await tx.agent.findFirst({
      where: { projectId: project.id, name: '文档问答助手' },
    });
    if (!agent) {
      const created = await tx.agent.create({
        data: {
          tenantId: tenant.id,
          projectId: project.id,
          name: '文档问答助手',
          description: '基于知识库回答问题的最小 Agent',
          status: 'DRAFT',
        },
      });
      const version = await tx.agentVersion.create({
        data: {
          tenantId: tenant.id,
          agentId: created.id,
          version: 1,
          systemPrompt: '你是 Orbit 的文档助手。只依据给定上下文回答，无法回答时明确说明。',
          graph: {
            entry: 'retrieve',
            nodes: [
              {
                id: 'retrieve',
                type: 'retrieve',
                config: { knowledgeBaseId: kb?.id ?? null, topK: 6 },
              },
              { id: 'answer', type: 'llm', config: { route: 'smart', temperature: 0.2 } },
            ],
            edges: [{ from: 'retrieve', to: 'answer' }],
          },
          config: { maxSteps: 8 },
          publishedAt: new Date(),
        },
      });
      await tx.agent.update({
        where: { id: created.id },
        data: { activeVersionId: version.id, status: 'ACTIVE' },
      });
    }
  });

  console.log('[seed] done');
  console.log(`[seed] login: ${DEMO.ownerEmail} / ${DEMO.ownerPassword}`);
}

main()
  .catch((error: unknown) => {
    console.error('[seed] failed', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
