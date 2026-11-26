/**
 * 种子数据：让 `pnpm bootstrap` 之后立刻有一个能登录、能点的环境。
 *
 * 约定：
 *   - 平台级数据（plans / model_prices）由 prisma/sql/04_plans.sql 负责，这里不重复。
 *   - 演示租户用固定 slug `demo`，重复执行不会重复创建。
 *   - 所有跨租户写入走 withBypass，租户内写入走 withTenant。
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

  const user = await withBypass(async (tx) =>
    tx.user.upsert({
      where: { email: DEMO.ownerEmail },
      update: {},
      create: {
        email: DEMO.ownerEmail,
        name: 'Demo Owner',
        passwordHash,
        emailVerifiedAt: new Date(),
        locale: 'zh-CN',
      },
    }),
  );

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
