import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import { renderApp } from '@/test/renderApp';
import { setViewport } from '@/test/viewport';
import { enableError } from '@/features/settings/JiraSection';

vi.mock('@/lib/api');

const saved = { enabled: true, site: 'smart.atlassian.net', clientId: 'cid', hasSecret: true, dockyardUrl: 'https://dock.example.com', projectKeys: ['SI', 'DNWL'] };

beforeEach(() => {
  vi.resetAllMocks();
  setViewport({ desktop: true });
  api.fetchSettingsServers.mockResolvedValue([]);
  api.fetchContainers.mockResolvedValue({ stacks: [], standalone: [] });
  api.fetchHistory.mockResolvedValue([]);
  api.fetchBuildRuns.mockResolvedValue({ runs: [], hasMore: false });
  api.fetchProjects.mockResolvedValue({});
  api.fetchJiraSettings.mockResolvedValue(saved);
});

describe('Jira settings', () => {
  it('keeps the saved secret when the field is left blank', async () => {
    api.updateJiraSettings.mockResolvedValue({ ...saved, clientId: 'cid2' });
    renderApp('/settings/jira');
    const user = userEvent.setup();
    const id = await screen.findByLabelText('Client ID');
    expect(screen.getByLabelText('Secret')).toHaveValue('');
    expect(screen.getByText('Saved. Leave blank to keep it.')).toBeInTheDocument();
    await user.clear(id);
    await user.type(id, 'cid2');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(api.updateJiraSettings).toHaveBeenCalled());
    const body = api.updateJiraSettings.mock.calls[0][0];
    expect(body).toEqual({ enabled: true, site: 'smart.atlassian.net', clientId: 'cid2', dockyardUrl: 'https://dock.example.com', projectKeys: 'SI, DNWL' });
    expect(body).not.toHaveProperty('clientSecret');
    expect(body).not.toHaveProperty('hasSecret');
  });

  it('shows the test failure reason', async () => {
    api.testJiraSettings.mockRejectedValue(new Error('POST https://api.atlassian.com/oauth/token returned 401'));
    renderApp('/settings/jira');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText(/Test failed: .*401/)).toBeInTheDocument();
    expect(api.testJiraSettings).toHaveBeenCalledWith({ site: 'smart.atlassian.net', clientId: 'cid', clientSecret: undefined });
  });
});

describe('enableError', () => {
  it('lists what is missing only when enabled', () => {
    expect(enableError({ enabled: false })).toBe('');
    expect(enableError({ enabled: true, site: 's', clientId: '', clientSecret: '', hasSecret: false, dockyardUrl: '' }))
      .toBe('To enable reporting, fill in: client ID, secret, Dockyard URL');
    expect(enableError({ enabled: true, site: 's', clientId: 'c', clientSecret: '', hasSecret: true, dockyardUrl: 'u' })).toBe('');
  });
});
