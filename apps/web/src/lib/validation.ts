/** 表单校验规则：前端先挡一层，后端仍会二次校验 */

import { z } from 'zod';

export const loginSchema = z.object({
  email: z.string().trim().min(1, '请输入邮箱').email('邮箱格式不正确'),
  password: z.string().min(8, '密码至少 8 位').max(128, '密码过长'),
});

export const registerSchema = z.object({
  email: z.string().trim().min(1, '请输入邮箱').email('邮箱格式不正确'),
  password: z.string().min(8, '密码至少 8 位').max(128, '密码过长'),
  name: z.string().trim().max(64, '昵称最多 64 字').optional(),
  tenantName: z.string().trim().min(2, '团队名称至少 2 个字符').max(64, '团队名称最多 64 字'),
});

export const createProjectSchema = z.object({
  name: z.string().trim().min(2, '项目名称至少 2 个字符').max(64, '项目名称最多 64 字'),
  description: z.string().trim().max(280, '描述最多 280 字').optional(),
});

export type LoginInput = z.infer<typeof loginSchema>;
export type RegisterInput = z.infer<typeof registerSchema>;
export type CreateProjectFormInput = z.infer<typeof createProjectSchema>;

/** zod 校验结果 → { 字段: 首条错误 }，便于直接渲染在输入框下 */
export function toFieldErrors(error: z.ZodError): Record<string, string> {
  const result: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path[0];
    if (typeof key === 'string' && !(key in result)) {
      result[key] = issue.message;
    }
  }
  return result;
}
