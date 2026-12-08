/**
 * 共享 Zod schema —— 前后端唯一的契约来源。
 *
 * 规则：
 *   1. 任何跨进程边界的数据结构都必须在这里定义；
 *   2. API 用 `schema.parse()` 校验入参，前端用 `schema.infer` 拿类型；
 *   3. 不要在这里 import 任何运行时依赖（不能依赖 node: 内置模块），
 *      因为这份代码会被打进浏览器 bundle。
 */
import { z } from 'zod';

// =============================================================================
// 基础
// =============================================================================

export const cuidSchema = z.string().min(20).max(40);
export const emailSchema = z.string().email('邮箱格式不正确').max(254).toLowerCase();
export const slugSchema = z
  .string()
  .min(2)
  .max(48)
  .regex(
    /^[a-z0-9][a-z0-9-]*[a-z0-9]$/,
    '只能包含小写字母、数字和连字符，且不能以连字符开头或结尾',
  );

export const paginationQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type PaginationQuery = z.infer<typeof paginationQuerySchema>;

export function paginated<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    items: z.array(item),
    nextCursor: z.string().nullable(),
    total: z.number().int().optional(),
  });
}

export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
    requestId: z.string().optional(),
  }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

// =============================================================================
// 鉴权
// =============================================================================

/** 密码策略：至少 12 位，不能是纯数字，不能出现在常见弱密码表里（服务端另有校验） */
export const passwordSchema = z
  .string()
  .min(12, '密码至少 12 位')
  .max(128, '密码最长 128 位')
  .refine((v) => !/^\d+$/.test(v), '密码不能是纯数字');

export const registerInputSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  name: z.string().min(1).max(80).optional(),
  tenantName: z.string().min(2, '工作区名称至少 2 个字符').max(80),
});
export type RegisterInput = z.infer<typeof registerInputSchema>;

export const loginInputSchema = z.object({
  email: emailSchema,
  password: z.string().min(1),
});
export type LoginInput = z.infer<typeof loginInputSchema>;

export const authTokensSchema = z.object({
  accessToken: z.string(),
  expiresIn: z.number().int(),
});
export type AuthTokens = z.infer<typeof authTokensSchema>;

/**
 * 查询参数里的布尔值解析（严格版）。
 *
 * ⚠️ **不能用 `z.coerce.boolean()`。**
 *
 *   `boolean` 的强制转换走的是 JS 的 `Boolean(value)`，
 *   而**非空字符串一律为 true**。实测：
 *     "true"  → true
 *     "false" → **true**
 *     "0"     → **true**
 *     "no"    → **true**
 *     ""      → false
 *
 *   于是 `?platformOnly=false` 会让过滤**反向生效** ——
 *   前端以为在看"全部"，实际只看到平台事件（或反之），
 *   而且接口返回 200，没有任何错误提示。
 *
 * 严格语义：只接受明确的肯定/否定词，其余一律拒绝（让请求快速失败，
 * 而不是静默给出相反的语义）。
 */
export const queryBoolean = z.union([z.boolean(), z.string()]).transform((value, ctx) => {
  if (typeof value === 'boolean') return value;
  const normalized = value.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  ctx.addIssue({
    code: 'custom',
    message: `布尔参数值非法：${value}（接受 true/false、1/0、yes/no、on/off）`,
  });
  return z.NEVER;
});

/** 带默认值的版本，供可选查询参数使用 */
export const queryBooleanWithDefault = (fallback: boolean) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === '') return fallback;
      if (typeof value === 'boolean') return value;
      const normalized = value.trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
      if (['false', '0', 'no', 'off'].includes(normalized)) return false;
      ctx.addIssue({
        code: 'custom',
        message: `布尔参数值非法：${value}（接受 true/false、1/0、yes/no、on/off）`,
      });
      return z.NEVER;
    });

export const tenantSummarySchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  planTier: z.enum(['FREE', 'PRO', 'TEAM', 'ENTERPRISE']),
  role: z.enum(['OWNER', 'ADMIN', 'MEMBER', 'VIEWER']),
});
export type TenantSummary = z.infer<typeof tenantSummarySchema>;

export const meResponseSchema = z.object({
  user: z.object({
    id: z.string(),
    email: z.string(),
    name: z.string().nullable(),
    avatarUrl: z.string().nullable(),
    locale: z.string(),
    /**
     * 平台管理员标记。
     *
     * 前端用它决定是否显示「管理端」入口。
     * 注意这只是 UX —— 真正的权限校验在后端每个 /v1/admin/* 路由上，
     * 前端隐藏入口不等于安全边界。
     */
    isPlatformAdmin: z.boolean(),
  }),
  tenants: z.array(tenantSummarySchema),
  activeTenantId: z.string().nullable(),
});
export type MeResponse = z.infer<typeof meResponseSchema>;

// =============================================================================
// 租户 / 项目
// =============================================================================

export const createTenantInputSchema = z.object({
  name: z.string().min(2).max(80),
  slug: slugSchema.optional(),
});
export type CreateTenantInput = z.infer<typeof createTenantInputSchema>;

export const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  status: z.enum(['ACTIVE', 'ARCHIVED']),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Project = z.infer<typeof projectSchema>;

export const createProjectInputSchema = z.object({
  name: z.string().min(1, '项目名必填').max(80),
  description: z.string().max(500).optional(),
});
export type CreateProjectInput = z.infer<typeof createProjectInputSchema>;

export const updateProjectInputSchema = z
  .object({
    name: z.string().min(1).max(80).optional(),
    description: z.string().max(500).nullable().optional(),
    status: z.enum(['ACTIVE', 'ARCHIVED']).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, '至少提供一个要更新的字段');
export type UpdateProjectInput = z.infer<typeof updateProjectInputSchema>;

// =============================================================================
// 知识库 / 文档
// =============================================================================

export const knowledgeBaseSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  embeddingModel: z.string(),
  dimensions: z.number().int().positive(),
  chunkSize: z.number().int().positive(),
  chunkOverlap: z.number().int().nonnegative(),
  documentCount: z.number().int().nonnegative().optional(),
  /** chunk 总数：让用户直观看到「入库了多少内容」 */
  chunkCount: z.number().int().nonnegative().optional(),
  createdAt: z.string().datetime(),
});
export type KnowledgeBase = z.infer<typeof knowledgeBaseSchema>;

export const createKnowledgeBaseInputSchema = z.object({
  name: z.string().min(1).max(80),
  description: z.string().max(500).optional(),
  embeddingModel: z.string().default('openai:text-embedding-3-small'),
  chunkSize: z.number().int().min(200).max(4000).default(800),
  chunkOverlap: z.number().int().min(0).max(1000).default(120),
  chunkStrategy: z.enum(['recursive', 'semantic', 'markdown', 'fixed']).default('recursive'),
});
export type CreateKnowledgeBaseInput = z.infer<typeof createKnowledgeBaseInputSchema>;

export const documentSchema = z.object({
  id: z.string(),
  name: z.string(),
  mimeType: z.string().nullable(),
  sizeBytes: z.number().int().nullable(),
  status: z.enum(['PENDING', 'PROCESSING', 'READY', 'FAILED']),
  errorMessage: z.string().nullable(),
  pageCount: z.number().int().nullable(),
  tokenCount: z.number().int().nullable(),
  indexedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});
export type DocumentDto = z.infer<typeof documentSchema>;

/** 文档列表查询：在通用分页上增加状态过滤 */
export const listDocumentsQuerySchema = paginationQuerySchema.extend({
  status: z.enum(['PENDING', 'PROCESSING', 'READY', 'FAILED']).optional(),
});
export type ListDocumentsQuery = z.infer<typeof listDocumentsQuerySchema>;

// =============================================================================
// 对话（流式）
// =============================================================================

export const chatRoleSchema = z.enum(['system', 'user', 'assistant', 'tool']);
export type ChatRole = z.infer<typeof chatRoleSchema>;

export const chatMessageInputSchema = z.object({
  role: chatRoleSchema,
  content: z.string(),
});
export type ChatMessageInput = z.infer<typeof chatMessageInputSchema>;

export const chatRequestSchema = z.object({
  conversationId: z.string().optional(),
  messages: z.array(chatMessageInputSchema).min(1).max(200),
  /** 逻辑模型别名，如 'fast' / 'smart'，由 ModelRoute 解析到具体供应商模型 */
  route: z.string().default('smart'),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().max(200_000).optional(),
  /** 关联的知识库，给了就走 RAG */
  knowledgeBaseIds: z.array(z.string()).max(5).default([]),
  /** 是否流式（SSE） */
  stream: z.boolean().default(true),
});
export type ChatRequest = z.infer<typeof chatRequestSchema>;

/** SSE 事件：前端按 `event:` 分发 */
export const sseEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('start'),
    runId: z.string(),
    messageId: z.string(),
    /** 用于续聊。兼容旧版服务端发出的 start 事件。 */
    conversationId: z.string().optional(),
  }),
  z.object({ type: z.literal('token'), delta: z.string() }),
  z.object({
    type: z.literal('citations'),
    citations: z.array(
      z.object({
        chunkId: z.string(),
        documentId: z.string(),
        documentName: z.string(),
        page: z.number().int().nullable(),
        score: z.number(),
        snippet: z.string(),
      }),
    ),
  }),
  z.object({
    type: z.literal('usage'),
    inputTokens: z.number().int(),
    outputTokens: z.number().int(),
  }),
  z.object({ type: z.literal('error'), code: z.string(), message: z.string() }),
  z.object({ type: z.literal('done') }),
]);
export type SseEvent = z.infer<typeof sseEventSchema>;

// =============================================================================
// Agent 运行
// =============================================================================

export const runSchema = z.object({
  id: z.string(),
  status: z.enum(['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'AWAITING_APPROVAL']),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  costUsd: z.number(),
  latencyMs: z.number().int().nullable(),
  output: z.unknown().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string().datetime(),
});
export type RunDto = z.infer<typeof runSchema>;

export const startRunInputSchema = z.object({
  agentId: z.string(),
  input: z.record(z.string(), z.unknown()).default({}),
  /** 客户端幂等键：重试不会重复执行、重复计费 */
  idempotencyKey: z.string().max(128).optional(),
});
export type StartRunInput = z.infer<typeof startRunInputSchema>;

// =============================================================================
// 用量
// =============================================================================

export const usagePointSchema = z.object({
  day: z.string(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  costUsd: z.number(),
  runs: z.number().int(),
});
export type UsagePoint = z.infer<typeof usagePointSchema>;

export const usageSummarySchema = z.object({
  periodStart: z.string().datetime(),
  periodEnd: z.string().datetime(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  costUsd: z.number(),
  runs: z.number().int(),
  quota: z.object({
    llmTokensPerMonth: z.number().int(),
    runsPerMonth: z.number().int(),
    usedPercent: z.number(),
  }),
  series: z.array(usagePointSchema),
});
export type UsageSummary = z.infer<typeof usageSummarySchema>;

// ---------------------------------------------------------------------------
// API Key 权限范围
//
// 为什么放在 contracts 而不是各处硬编码：
//   这个枚举此前在三个地方重复定义（后端 middleware/auth.ts、
//   api-keys/routes.ts、前端 credentials-api.ts）。
//   新增一个 scope 时漏改任何一处，就会「前端能选但后端拒绝」（400）
//   或「后端支持但前端无法授予」——两类都是线上故障。
//
//   单一来源后，后端用 apiKeyScopeSchema 校验，前端用 API_KEY_SCOPES 渲染，
//   类型层面强制一致。
// ---------------------------------------------------------------------------

/** 所有可授予的 API Key 权限。新增时只需改这里。 */
export const API_KEY_SCOPES = [
  'chat:write',
  'documents:read',
  'documents:write',
  'knowledge-bases:read',
  /**
   * 知识库的写权限。
   *
   * ⚠️ 补这两个 scope 是因为 SDK 暴露了 create/delete：
   *   `orbit.knowledgeBases.create()` / `.delete()`
   * 早期只有 `knowledge-bases:read`，SDK 这两个方法**永远 403** ——
   * 文档说能用，实际调不通。
   *
   * 创建/删除知识库是破坏性操作，单独成 scope 便于最小授权：
   * 只需要读的 Key 不会被误授予写能力。
   */
  'knowledge-bases:write',
  /**
   * 项目的读写权限。
   *
   * 同理：SDK 的 `projects.list()` / `projects.create()` 早期 403。
   *
   * ⚠️ 注意与「项目级 Key」的区别：
   *   项目级 Key（带 projectId）即使有 `projects:read`，
   *   也只能看到自己那个项目；`projects:write` 不允许它创建新项目
   *   （见 projects/routes.ts 的 handler）。
   */
  'projects:read',
  'projects:write',
  'runs:read',
  'runs:write',
] as const;

export const apiKeyScopeSchema = z.enum(API_KEY_SCOPES);
export type ApiKeyScope = z.infer<typeof apiKeyScopeSchema>;

/** 每个 scope 的展示文案（前端渲染用，与枚举同源不会漂移） */
export const API_KEY_SCOPE_DESCRIPTIONS: Record<
  ApiKeyScope,
  { label: string; description: string }
> = {
  'chat:write': { label: '对话', description: '调用 /v1/chat 发起问答' },
  'documents:read': { label: '读文档', description: '查看知识库内的文档列表' },
  'documents:write': { label: '写文档', description: '上传与删除文档' },
  'knowledge-bases:read': { label: '读知识库', description: '查看知识库列表与详情' },
  'knowledge-bases:write': {
    label: '写知识库',
    description: '创建与删除知识库（破坏性，谨慎授予）',
  },
  'projects:read': { label: '读项目', description: '查看项目列表与详情' },
  'projects:write': { label: '写项目', description: '创建与修改项目' },
  'runs:read': { label: '读运行', description: '查询 Agent 运行记录' },
  'runs:write': { label: '写运行', description: '发起 Agent 运行' },
};
