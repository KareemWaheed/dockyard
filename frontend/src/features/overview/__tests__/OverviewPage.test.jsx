import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as matrix from '@/features/overview/buildMatrix';
import * as api from '@/lib/api';
import { renderApp } from '@/test/renderApp';

vi.mock('@/lib/api');

const ctr = (name, tag, extra = {}) => ({
  name, serviceName: name, image: `reg/${name}:${tag}`, status: 'running', managed: true, stackPath: '/m', stackName: 'Main', ...extra,
});
const envData = (containers) => ({ stacks: [{ name: 'Main', path: '/m', containers }], standalone: [] });

beforeEach(() => {
  vi.resetAllMocks();
  api.fetchSettingsServers.mockResolvedValue([{ env_key: 'dev' }, { env_key: 'stage' }, { env_key: 'prod', aws_sg_id: 'sg-1' }]);
  api.fetchContainers.mockImplementation(async (env) => {
    if (env === 'dev') return envData([ctr('frontend', '2.0'), ctr('backend', '5')]);
    if (env === 'stage') return envData([ctr('frontend', '1.0'), ctr('backend', '5'), ctr('worker', '3', { status: 'stopped', exitCode: 1 })]);
    throw new Error('ssh: connect timeout');
  });
});

const cell = async (service, env) => {
  const row = (await screen.findByRole('rowheader', { name: new RegExp(`^${service}`) })).closest('tr');
  const envs = ['dev', 'stage', 'prod'];
  return within(row).getAllByRole('gridcell')[envs.indexOf(env)];
};

describe('Overview', () => {
  it('shows tags per env, marks drift, stopped state and unreachable envs', async () => {
    renderApp('/');
    expect(await cell('frontend', 'stage')).toHaveAttribute('data-drift', 'true');
    expect(await cell('backend', 'stage')).not.toHaveAttribute('data-drift');
    expect(within(await cell('worker', 'stage')).getByText('stopped')).toBeInTheDocument();
    expect(within(await cell('worker', 'dev')).getByText('not deployed')).toBeInTheDocument();
    expect(await screen.findByRole('columnheader', { name: /prod.*unreachable/i })).toBeInTheDocument();
  });

  it('opens the drawer URL on click and prefills the upstream tag on promote (p)', async () => {
    const { router } = renderApp('/');
    const user = userEvent.setup();
    await user.click(await cell('backend', 'dev'));
    expect(router.state.location.search).toBe('?open=dev%2Fbackend&tab=deploy');
    (await cell('frontend', 'stage')).focus();
    await user.keyboard('p');
    expect(router.state.location.search).toBe('?open=stage%2Ffrontend&tab=deploy&tag=2.0');
  });

  it('filters by name and by "only differences"', async () => {
    renderApp('/');
    const user = userEvent.setup();
    await screen.findByRole('rowheader', { name: /^frontend/ });
    await user.click(screen.getByRole('checkbox', { name: 'Only differences' }));
    await waitFor(() => expect(screen.queryByRole('rowheader', { name: /^backend/ })).toBeNull());
    expect(screen.getByRole('rowheader', { name: /^frontend/ })).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'Only differences' }));
    await user.type(screen.getByRole('searchbox', { name: 'Filter services' }), 'work');
    await waitFor(() => expect(screen.queryByRole('rowheader', { name: /^frontend/ })).toBeNull());
    expect(screen.getByRole('rowheader', { name: /^worker/ })).toBeInTheDocument();
  });

  it('does not let the grid steal Enter from the unreachable popover (I-3)', async () => {
    const { router } = renderApp('/');
    const user = userEvent.setup();
    const trigger = await screen.findByRole('button', { name: /prod.*unreachable/i });
    trigger.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByText("Can't reach prod")).toBeInTheDocument();
    expect(router.state.location.search).not.toMatch(/open=/);
  });

  it('offers a retry for a failed server list rather than reporting an empty fleet', async () => {
    api.fetchSettingsServers.mockRejectedValue(new Error('unavailable'));
    renderApp('/');
    expect(await screen.findByText("Couldn't load the server list.")).toBeInTheDocument();
    expect(screen.queryByText('No managed services found.')).toBeNull();
    api.fetchSettingsServers.mockResolvedValue([]);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No servers yet')).toBeInTheDocument();
  });

  it('keeps recovery links visible when no rows are available', async () => {
    api.fetchContainers.mockRejectedValue(new Error('unavailable'));
    renderApp('/');
    expect(await screen.findByRole('link', { name: 'STAGE · unreachable' })).toHaveAttribute('href', '/env/stage');
    expect(screen.queryByText('No managed services found.')).toBeNull();
  });

  it('manual refresh skips inactive cached environments', async () => {
    const { queryClient } = renderApp('/');
    await cell('frontend', 'stage');
    const inactive = vi.fn().mockResolvedValue(envData([]));
    await queryClient.fetchQuery({ queryKey: ['containers', 'archived'], queryFn: inactive });
    api.fetchContainers.mockClear();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Refresh all environments' }));
    expect(api.fetchContainers).toHaveBeenCalledWith('stage');
    expect(inactive).toHaveBeenCalledTimes(1);
  });

  it('updates the clock without rebuilding the matrix', async () => {
    const build = vi.spyOn(matrix, 'buildMatrix');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      renderApp('/');
      await screen.findByRole('columnheader', { name: /prod.*unreachable/i });
      const button = screen.getByRole('button', { name: 'Refresh all environments' });
      expect(button).toHaveTextContent('0s');
      build.mockClear();
      act(() => vi.advanceTimersByTime(3000));
      expect(button).toHaveTextContent('3s');
      expect(build).not.toHaveBeenCalled();
    } finally {
      build.mockRestore();
      vi.useRealTimers();
    }
  });

  it('shows the setup card when no servers are configured', async () => {
    api.fetchSettingsServers.mockResolvedValue([]);
    renderApp('/');
    expect(await screen.findByRole('link', { name: 'Add your first server' })).toHaveAttribute('href', '/settings/servers');
  });
});
