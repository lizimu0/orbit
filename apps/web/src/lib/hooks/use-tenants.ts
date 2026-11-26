'use client';

import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../api-client';
import { normalizeTenantList, normalizeTenantResponse } from '../api-types';
import type { ApiTenant } from '../api-types';

export const tenantKeys = {
  all: ['tenants'] as const,
  list: () => [...tenantKeys.all, 'list'] as const,
  current: () => [...tenantKeys.all, 'current'] as const,
};

async function fetchTenants(): Promise<ApiTenant[]> {
  const data = await apiClient.get<unknown>('/tenants');
  return normalizeTenantList(data);
}

async function fetchCurrentTenant(): Promise<ApiTenant | null> {
  const data = await apiClient.get<unknown>('/tenants/current');
  return normalizeTenantResponse(data);
}

/** 租户列表：GET /v1/tenants（顶部租户切换用） */
export function useTenants() {
  return useQuery({
    queryKey: tenantKeys.list(),
    queryFn: fetchTenants,
    staleTime: 60_000,
    retry: 1,
  });
}

/** 当前租户：GET /v1/tenants/current */
export function useCurrentTenant() {
  return useQuery({
    queryKey: tenantKeys.current(),
    queryFn: fetchCurrentTenant,
    staleTime: 60_000,
    retry: 1,
  });
}
