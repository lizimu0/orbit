'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient, setAccessToken } from '../api-client';

/**
 * 退出登录：POST /v1/auth/logout 清掉后端 session 与 httpOnly cookie。
 * 即使后端不可达也清空本地缓存并放行，避免用户卡在已登录界面。
 */
export function useLogout() {
  const queryClient = useQueryClient();

  return useMutation<void, Error, void>({
    mutationFn: async () => {
      try {
        await apiClient.post<void>('/auth/logout');
      } finally {
        setAccessToken(null);
      }
    },
    onSettled: () => {
      queryClient.clear();
    },
  });
}
