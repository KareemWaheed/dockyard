import { useMutation, useMutationState, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { containerAction, fetchContainers, fetchSettingsServers } from '@/lib/api';

export const ENV_POLL_MS = 30000;

// Retry a failed query once — unless the SSO session expired, which a retry can't fix.
export const retryOnce = (failures, err) => !err?.sessionExpired && failures < 1;
export const ACTION_KEY = 'container-action';

export const qk = {
  servers: ['servers'],
  containers: (env) => ['containers', env],
  history: (env, container, limit) => ['history', env ?? 'all', container ?? '', limit],
  suggestions: (env, service, image, current) => ['suggestions', env, service, image, current],
  buildProjects: ['build-projects'],
  buildRuns: (project) => ['build-runs', project],
  // Child of buildRuns(project): invalidating buildRuns(project) also refreshes the page's list.
  buildRunPages: (project) => ['build-runs', project, 'pages'],
  buildRun: (project, num) => ['build-run', project, num],
  branches: (project) => ['branches', project],
  caproverTargets: ['caprover-targets'],
  flywayEnvs: ['flyway-envs'],
  flywayRuns: ['flyway-runs'],
  flywayRun: (id) => ['flyway-run', id],
  maintenance: (env) => ['maintenance', env],
};

export function useServers() {
  return useQuery({ queryKey: qk.servers, queryFn: fetchSettingsServers, staleTime: 60000 });
}

// A missing flag (older backend) counts as enabled.
export const isServerEnabled = (s) => s?.enabled !== 0 && s?.enabled !== false;

// Enabled envs only: everything built on this (useAllEnvs, sidebar, overview…) never polls a
// disabled server. Pass includeDisabled for lists that should still offer them (history filters, pickers).
export function useEnvKeys({ includeDisabled = false } = {}) {
  const { data } = useServers();
  return (data || []).filter((s) => includeDisabled || isServerEnabled(s)).map((s) => s.env_key);
}

// Same-key refetches retain their snapshot. Never reuse another environment's rows.
export function envQueryOptions(env) {
  return {
    queryKey: qk.containers(env),
    queryFn: () => fetchContainers(env),
    enabled: !!env,
    refetchInterval: ENV_POLL_MS,
    refetchIntervalInBackground: false,
    retry: retryOnce,
  };
}

export function useEnvContainers(env) {
  return useQuery(envQueryOptions(env));
}

// One entry per env, in settings order. `data` survives failed refetches (stale).
export function useAllEnvs() {
  const envs = useEnvKeys();
  const results = useQueries({ queries: envs.map(envQueryOptions) });
  return envs.map((env, i) => {
    const q = results[i];
    return {
      env,
      data: q.data,
      isLoading: q.isLoading,
      isError: q.isError,
      error: q.error,
      isFetching: q.isFetching,
      dataUpdatedAt: q.dataUpdatedAt,
    };
  });
}

export function refreshActionQueries(client, env) {
  client.invalidateQueries({ queryKey: qk.containers(env) });
  client.invalidateQueries({ queryKey: ['history'] });
}

// One hook instance can act on many containers of an env (the bulk bar does).
// variables: { container, action (logical name), endpoint, body }
export function useContainerAction(env, { refreshOnSettled = true } = {}) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: [ACTION_KEY, env],
    mutationFn: ({ container, endpoint, body }) =>
      containerAction(env, container.name, endpoint, {
        stackPath: container.stackPath,
        stackId: container.stackId,
        serviceName: container.serviceName || container.name,
        stackName: container.stackName || '',
        ...body,
      }),
    onSettled: () => {
      if (refreshOnSettled) refreshActionQueries(qc, env);
    },
  });
}

// Pending action for one container, from any useContainerAction instance of that env.
export function usePendingAction(env, containerName) {
  const pending = useMutationState({
    filters: {
      mutationKey: [ACTION_KEY, env],
      status: 'pending',
      predicate: (m) => m.state.variables?.container?.name === containerName,
    },
    select: (m) => ({ action: m.state.variables.action, body: m.state.variables.body }),
  });
  return pending[0] ?? null;
}
