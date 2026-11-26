import {
  createProjectInputSchema,
  paginationQuerySchema,
  projectSchema,
  updateProjectInputSchema,
} from '@orbit/contracts';
import { z } from 'zod';

export { createProjectInputSchema, projectSchema, updateProjectInputSchema };

/** 列表查询：在通用分页基础上增加状态过滤与搜索 */
export const listProjectsQuerySchema = paginationQuerySchema.extend({
  status: z.enum(['ACTIVE', 'ARCHIVED']).optional(),
  /** 按名称模糊搜索（pg_trgm 索引支持） */
  q: z.string().max(100).optional(),
});
export type ListProjectsQuery = z.infer<typeof listProjectsQuerySchema>;

export const listProjectsResponseSchema = z.object({
  items: z.array(projectSchema),
  nextCursor: z.string().nullable(),
  total: z.number().int(),
});

export const projectIdParamSchema = z.object({
  id: z.string().min(1),
});
