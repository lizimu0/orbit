/**
 * 认证模块的请求/响应契约。
 *
 * 复用 @orbit/contracts 里前后端共用的 schema（密码策略、邮箱归一化等），
 * 这里只补充「仅服务端需要」的部分（令牌响应、会话视图）。
 */
import {
  authTokensSchema,
  loginInputSchema,
  meResponseSchema,
  registerInputSchema,
} from '@orbit/contracts';
import { z } from 'zod';

export type {
  AuthTokens,
  LoginInput,
  MeResponse,
  RegisterInput,
} from '@orbit/contracts';
export { authTokensSchema, loginInputSchema, meResponseSchema, registerInputSchema };

/** refresh 允许把令牌放在 body 里（非浏览器客户端），也支持 cookie */
export const refreshInputSchema = z.object({
  refreshToken: z.string().min(1).optional(),
});
export type RefreshInput = z.infer<typeof refreshInputSchema>;

/** 登录/注册成功的响应：access token 进 body，refresh 只进 httpOnly cookie */
export const sessionResponseSchema = z.object({
  accessToken: z.string(),
  expiresIn: z.number().int(),
  user: z.object({
    id: z.string(),
    email: z.string(),
    name: z.string().nullable(),
  }),
  tenant: z
    .object({
      id: z.string(),
      slug: z.string(),
      name: z.string(),
      role: z.enum(['OWNER', 'ADMIN', 'MEMBER', 'VIEWER']),
    })
    .nullable(),
});
export type SessionResponse = z.infer<typeof sessionResponseSchema>;

export const logoutInputSchema = z.object({
  /** 可选：指定要撤销的 refresh token；不传则撤销当前会话 */
  refreshToken: z.string().optional(),
  /** 为 true 时撤销该用户所有会话（「退出所有设备」） */
  allDevices: z.boolean().default(false),
});
export type LogoutInput = z.infer<typeof logoutInputSchema>;
