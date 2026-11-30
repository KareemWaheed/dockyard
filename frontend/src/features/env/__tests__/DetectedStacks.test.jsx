import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import { renderApp } from '@/test/renderApp';

vi.mock('@/lib/api');

const c = (name, stackPath, stackName) => ({ name, serviceName: name, image: `reg/${name}:1`, status: 'running', managed: true, stackPath, stackName });
beforeEach(() => {
  vi.resetAllMocks();
  api.fetchSettingsServers.mockResolvedValue([{ env_key: 'stage' }]);
  // Row 1 is hidden, so the screen order no longer matches the server's row order.
  api.fetchContainers.mockResolvedValue({
    stacks: [
      { id: 3, index: 2, name: 'beta', path: '/s/beta/dc.yml', auto: true, containers: [c('api', '/s/beta/dc.yml', 'beta')] },
      { id: 4, index: 3, name: 'app', path: '/s/app/dc.yml,/s/app/dc.prod.yml', auto: true, containers: [c('web', '/s/app/dc.yml,/s/app/dc.prod.yml', 'app')] },
    ],
    standalone: [],
  });
  api.addService.mockImplementation(async (_e, _r, body) => (body.dryRun ? { ok: true, preview: { yaml: 'cache: {}', env: [] } } : { ok: true }));
});

describe('detected stacks', { timeout: 20000 }, () => {
  it('adds a service by the stack id, and not to a multi-file stack', async () => {
    renderApp('/env/stage');
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('button', { name: 'Add service to beta' }));
    expect(screen.queryByRole('button', { name: 'Add service to app' })).toBeNull();
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Service name'), 'cache');
    await user.type(within(dialog).getByLabelText('Image repository'), 'redis');
    await user.type(within(dialog).getByLabelText('Tag'), '7');
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    await user.click(await within(dialog).findByRole('button', { name: 'Create service' }));
    // both the preview and the create go to the stack id
    await waitFor(() => expect(api.addService).toHaveBeenCalledTimes(2));
    expect(api.addService.mock.calls.map((call) => call[1])).toEqual(['id:3', 'id:3']);
    expect(api.addService).toHaveBeenLastCalledWith('stage', 'id:3', expect.objectContaining({ name: 'cache' }));
  });

  it('keeps the dialog on its stack when a poll adds a stack above it', async () => {
    const { queryClient } = renderApp('/env/stage');
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('button', { name: 'Add service to beta' }));
    const first = await api.fetchContainers.mock.results[0].value;
    api.fetchContainers.mockResolvedValue({
      ...first,
      stacks: [{ id: 5, index: 4, name: 'edge', path: '/s/edge/dc.yml', auto: true, containers: [c('proxy', '/s/edge/dc.yml', 'edge')] }, ...first.stacks],
    });
    await queryClient.refetchQueries();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add service to edge', hidden: true })).toBeInTheDocument());
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Service name'), 'cache');
    await user.type(within(dialog).getByLabelText('Image repository'), 'redis');
    await user.type(within(dialog).getByLabelText('Tag'), '7');
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    await user.click(await within(dialog).findByRole('button', { name: 'Create service' }));
    // both the preview and the create go to the stack id
    await waitFor(() => expect(api.addService).toHaveBeenCalledTimes(2));
    expect(api.addService.mock.calls.map((call) => call[1])).toEqual(['id:3', 'id:3']);
    expect(api.addService).toHaveBeenLastCalledWith('stage', 'id:3', expect.objectContaining({ name: 'cache' }));
  });

  it('shows a stack whose compose ps failed with its error', async () => {
    api.fetchContainers.mockResolvedValue({
      stacks: [{ id: 1, index: 0, name: 'Main', path: '/m/dc.yml', auto: false, containers: [], error: 'Command failed (exit 1): no such file'+'\n'+'more detail' }],
      standalone: [],
    });
    renderApp('/env/stage');
    const el = await screen.findByText("Couldn't list this stack: Command failed (exit 1): no such file");
    expect(el).toHaveAttribute("title", "Command failed (exit 1): no such file\nmore detail");
  });

  it('shows two detected stacks of one compose file (two projects) separately', async () => {
    api.fetchContainers.mockResolvedValue({
      stacks: [
        { id: 7, name: 'infra', path: '/s/infra/dc.yml', project: 'le', auto: true, containers: [c('nginx', '/s/infra/dc.yml', 'infra')] },
        { id: 8, name: 'infra (infra)', path: '/s/infra/dc.yml', project: 'infra', auto: true, containers: [c('nginx2', '/s/infra/dc.yml', 'infra (infra)')] },
      ],
      standalone: [],
    });
    const errors = vi.spyOn(console, 'error');
    renderApp('/env/stage');
    expect(await screen.findByRole('button', { name: 'Add service to infra' })).toBeInTheDocument();
    expect(errors.mock.calls.some((args) => String(args[0]).includes('same key'))).toBe(false);
    errors.mockRestore();
    expect(screen.getByRole('button', { name: 'Add service to infra (infra)' })).toBeInTheDocument();
    expect(screen.getByText('nginx2')).toBeInTheDocument();
  });
});
