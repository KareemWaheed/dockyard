import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient } from '@tanstack/react-query';
import * as api from '@/lib/api';
import { AppProviders } from '@/app/AppProviders';
import { BulkBar } from '@/features/env/BulkBar';
import * as queries from '@/lib/queries';

vi.mock('@/lib/api');
vi.mock('@/lib/queries', async (importOriginal) => ({ ...(await importOriginal()), useAllEnvs: vi.fn() }));

const svc = (name, tag, extra = {}) => ({ name, serviceName: name, image: `reg/${name}:${tag}`, status: 'running', managed: true, stackPath: '/m', stackName: 'Main', ...extra });

const setup = (containers, client = new QueryClient(), onCompleted = vi.fn()) => {
  render(
    <AppProviders queryClient={client}>
      <BulkBar env="stage" containers={containers} onClear={() => {}} onCompleted={onCompleted} />
    </AppProviders>,
  );
  return userEvent.setup();
};

describe('BulkBar', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.fetchSettingsServers.mockResolvedValue([{ env_key: 'dev' }, { env_key: 'stage' }, { env_key: 'prod' }]);
    api.containerAction.mockResolvedValue({ ok: true });
  });

  it('excludes envs with stale (errored) data from tag suggestions (M-7)', async () => {
    // Same-key refetch: `data` survives from a prior successful fetch,
    // but the env's most recent refetch failed (isError: true) — those stale
    // tags must not be offered as deploy targets, same as DeployTab.
    queries.useAllEnvs.mockReturnValue([
      { env: 'dev', data: { stacks: [{ name: 'Main', path: '/m', containers: [svc('web', '9.9')] }], standalone: [] }, isError: false },
      { env: 'prod', data: { stacks: [{ name: 'Main', path: '/m', containers: [svc('web', '5.5')] }], standalone: [] }, isError: true },
    ]);
    const user = setup([svc('web', '1.0')]);
    expect(queries.useAllEnvs).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Set tag…' }));
    expect(await screen.findByText('9.9')).toBeInTheDocument();
    expect(screen.queryByText('5.5')).toBeNull();
  });

  it('runs sequentially and refreshes once after partial failure, not per container', async () => {
    const client = new QueryClient();
    const refresh = vi.spyOn(client, 'invalidateQueries');
    const onCompleted = vi.fn();
    let finish;
    api.containerAction
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockRejectedValueOnce(new Error('unavailable'));
    const user = setup(['web', 'worker', 'api'].map((name) => svc(name, '1.0')), client, onCompleted);
    await user.click(screen.getByRole('button', { name: 'Restart' }));
    await waitFor(() => expect(api.containerAction).toHaveBeenCalledTimes(1));
    expect(refresh).not.toHaveBeenCalled();
    finish({ ok: true });

    await waitFor(() => expect(onCompleted).toHaveBeenCalledWith(['web', 'api']));
    expect(api.containerAction.mock.calls.map(([, name]) => name)).toEqual(['web', 'worker', 'api']);
    expect(refresh.mock.calls).toEqual([
      [{ queryKey: ['containers', 'stage'] }],
      [{ queryKey: ['history'] }],
    ]);
    expect(await screen.findByText('1 of 3 failed: worker')).toBeInTheDocument();
  });

  it('shows a human success message instead of the raw action key (M-7)', async () => {
    queries.useAllEnvs.mockReturnValue([]);
    const user = setup([svc('web', '1.0'), svc('worker', '1.0')]);
    await user.click(screen.getByRole('button', { name: /Pull & recreate/ }));
    await waitFor(() => expect(api.containerAction).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/recreated from a fresh pull/)).toBeInTheDocument();
    expect(screen.queryByText(/^pull-recreate done/)).toBeNull();
  });
});
