'use client';

import type { QueryClient } from '@tanstack/react-query';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../api-client';
import type { ApiProject, CreateProjectInput, UpdateProjectInput } from '../api-types';
import { normalizeProjectList, normalizeProjectResponse } from '../api-types';

export const projectKeys = {
  all: ['projects'] as const,
  list: () => [...projectKeys.all, 'list'] as const,
  detail: (id: string) => [...projectKeys.all, 'detail', id] as const,
};

async function fetchProjects(): Promise<ApiProject[]> {
  const data = await apiClient.get<unknown>('/projects');
  return normalizeProjectList(data);
}

/** 项目列表：GET /v1/projects */
export function useProjects() {
  return useQuery({
    queryKey: projectKeys.list(),
    queryFn: fetchProjects,
    staleTime: 20_000,
  });
}

interface OptimisticContext {
  previous: ApiProject[] | undefined;
  optimisticId: string;
}

function readCachedProjects(queryClient: QueryClient): ApiProject[] | undefined {
  return queryClient.getQueryData<ApiProject[]>(projectKeys.list());
}

/** 新建项目：乐观插入临时条目，成功后用服务端返回替换 */
export function useCreateProject() {
  const queryClient = useQueryClient();

  return useMutation<ApiProject, Error, CreateProjectInput, OptimisticContext>({
    mutationFn: async (input) => {
      const data = await apiClient.post<unknown>('/projects', {
        name: input.name,
        ...(input.description ? { description: input.description } : {}),
      });
      const project = normalizeProjectResponse(data);
      if (!project) throw new Error('后端返回的项目数据无法解析');
      return project;
    },
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: projectKeys.list() });
      const previous = readCachedProjects(queryClient);
      const optimisticId = `optimistic-${Date.now()}`;
      const now = new Date().toISOString();
      const optimistic: ApiProject = {
        id: optimisticId,
        name: input.name,
        slug: input.name,
        description: input.description ?? null,
        status: 'ACTIVE',
        createdAt: now,
        updatedAt: now,
      };
      queryClient.setQueryData<ApiProject[]>(projectKeys.list(), (current) => [
        optimistic,
        ...(current ?? []),
      ]);
      return { previous, optimisticId };
    },
    onError: (_error, _input, context) => {
      if (context?.previous) {
        queryClient.setQueryData<ApiProject[]>(projectKeys.list(), context.previous);
      }
    },
    onSuccess: (project, _input, context) => {
      queryClient.setQueryData<ApiProject[]>(projectKeys.list(), (current) =>
        (current ?? []).map((item) => (item.id === context?.optimisticId ? project : item)),
      );
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: projectKeys.all });
    },
  });
}

export interface UpdateProjectVariables {
  id: string;
  input: UpdateProjectInput;
}

/** 更新项目：PATCH /v1/projects/:id */
export function useUpdateProject() {
  const queryClient = useQueryClient();

  return useMutation<ApiProject, Error, UpdateProjectVariables, OptimisticContext>({
    mutationFn: async ({ id, input }) => {
      const data = await apiClient.patch<unknown>(`/projects/${id}`, input);
      const project = normalizeProjectResponse(data);
      if (!project) throw new Error('后端返回的项目数据无法解析');
      return project;
    },
    onMutate: async ({ id, input }) => {
      await queryClient.cancelQueries({ queryKey: projectKeys.list() });
      const previous = readCachedProjects(queryClient);
      queryClient.setQueryData<ApiProject[]>(projectKeys.list(), (current) =>
        (current ?? []).map((item) => {
          if (item.id !== id) return item;
          return {
            ...item,
            name: input.name ?? item.name,
            description: input.description === undefined ? item.description : input.description,
            status: input.status ?? item.status,
            updatedAt: new Date().toISOString(),
          };
        }),
      );
      return { previous, optimisticId: id };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) {
        queryClient.setQueryData<ApiProject[]>(projectKeys.list(), context.previous);
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: projectKeys.all });
    },
  });
}

/** 删除项目：DELETE /v1/projects/:id（乐观移除，失败回滚） */
export function useDeleteProject() {
  const queryClient = useQueryClient();

  return useMutation<void, Error, string, OptimisticContext>({
    mutationFn: async (id) => {
      await apiClient.delete<void>(`/projects/${id}`);
    },
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: projectKeys.list() });
      const previous = readCachedProjects(queryClient);
      queryClient.setQueryData<ApiProject[]>(projectKeys.list(), (current) =>
        (current ?? []).filter((item) => item.id !== id),
      );
      return { previous, optimisticId: id };
    },
    onError: (_error, _id, context) => {
      if (context?.previous) {
        queryClient.setQueryData<ApiProject[]>(projectKeys.list(), context.previous);
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: projectKeys.all });
    },
  });
}
