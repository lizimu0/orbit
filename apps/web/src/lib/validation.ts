/** 表单校验规则：前端先挡一层，后端仍会二次校验 */

import { loginInputSchema, registerInputSchema } from '@orbit/contracts';
import { z } from 'zod';

/**
 * 登录 / 注册表单**直接复用 contracts 的 schema**。
 *
 * ── 为什么不能各写一份 ──
 *
 *   早期前端自己写死 `min(8)`，与后端规则冲突：
 *
 *   | 场景     | 前端（早期）        | 后端（contracts）          |
 *   | -------- | ------------------- | -------------------------- |
 *   | 注册密码 | min(8)              | **min(12) + 非纯数字**     |
 *   | 登录密码 | min(8)              | min(1)                     |
 *
 *   两种真实故障：
 *     1. 用户输入 8-11 位密码 → **前端放行、后端 400**
 *        —— 表现为"表单没报错，点了提交才说密码太短"，非常困惑
 *     2. 老用户用 8 位以内的历史密码登录 → **前端直接拦住**
 *        —— 后端明明接受（登录不该校验强度，只该校验非空），用户无法登录
 *
 *   复用同一份 schema 后永远不会漂移。
 *   `loginInputSchema` 的 password 是 `min(1)` 正是这个原因：
 *   登录只验"有没有填"，强度规则只属于注册。
 */
export const loginSchema = loginInputSchema;
export const registerSchema = registerInputSchema;

export const createProjectSchema = z.object({
  name: z.string().trim().min(2, '项目名称至少 2 个字符').max(64, '项目名称最多 64 字'),
  description: z.string().trim().max(280, '描述最多 280 字').optional(),
});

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
