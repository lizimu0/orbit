'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { apiClient, setAccessToken } from '../api-client';

/**
 * 退出登录：POST /v1/auth/logout 清掉后端 session 与 httpOnly cookie。
 *
 * ⚠️ **必须传空对象 body，不能省略。**
 *
 *   后端路由声明了 `body: logoutInputSchema`（Zod 对象）。
 *   Fastify 对声明了 body 的 POST 会强制校验：不带 body 时收到 null
 *   → 返回 422 VALIDATION_FAILED（Expected object, received null）。
 *   实测：退出登录 100% 失败，界面弹「退出失败」但不跳转，
 *   用户既退不出去也回不到登录页。
 *
 * 即使后端调用失败也要清空本地状态并跳转 —— 否则用户被卡住。
 * cookie 的清除由后端响应完成；若后端不可达，前端至少清掉内存里的 token。
 */
export function useLogout() {
  const queryClient = useQueryClient();
  const router = useRouter();

  return useMutation<void, Error, void>({
    mutationFn: async () => {
      try {
        // 空对象：让后端拿到 {} 而不是 null
        await apiClient.post<void>('/auth/logout', {});
      } catch {
        // 后端失败（网络/已过期/422）不阻断本地退出：
        // 用户明确表达了要退出，不能因为后端问题把人卡在已登录界面。
      } finally {
        setAccessToken(null);
      }
    },
    onSettled: () => {
      // 无论成功失败都清缓存并回登录页
      queryClient.clear();
      router.replace('/login');
    },
  });
}
