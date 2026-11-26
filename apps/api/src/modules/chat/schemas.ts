import { chatRequestSchema } from '@orbit/contracts';
import { z } from 'zod';

export { chatRequestSchema };

/** 问答必须指定项目：知识库与运行记录都挂在项目下 */
export const chatBodySchema = chatRequestSchema.extend({
  /** 项目 id。省略时路由层会用租户下的第一个活跃项目。 */
  projectId: z.string().min(1).optional(),
});

export type ChatBody = z.infer<typeof chatBodySchema>;

/** 非流式响应的形状（stream:false 时使用） */
export const chatResponseSchema = z.object({
  runId: z.string(),
  conversationId: z.string(),
  messageId: z.string(),
  content: z.string(),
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
  usage: z.object({
    inputTokens: z.number().int(),
    outputTokens: z.number().int(),
  }),
});
