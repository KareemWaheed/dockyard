import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import { renderApp } from '@/test/renderApp';
import { setViewport } from '@/test/viewport';
import { enableError, setEnvType } from '@/features/settings/JiraSection';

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
    expect(body).toEqual({ enabled: true, site: 'smart.atlassian.net', clientId: 'cid2', dockyardUrl: 'https://dock.example.com', projectKeys: 'SI, DNWL', envTypes: {}, envUrls: {} });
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
  const base = { enabled: true, site: 'smart.atlassian.net', clientId: 'c', clientSecret: '', hasSecret: true, dockyardUrl: 'https://dock.example.com' };
  it('lists what is missing only when enabled', () => {
    expect(enableError({ ...base, enabled: false, site: '', clientId: '', dockyardUrl: '' })).toBe('');
    expect(enableError({ ...base, site: '', clientId: '  ', hasSecret: false, clientSecret: ' ', dockyardUrl: '' }))
      .toBe('To enable reporting, fill in: site, client ID, secret, Dockyard URL');
    expect(enableError(base)).toBe('');
  });
  it('checks the site and URL formats like the server', () => {
    expect(enableError({ ...base, site: 'evil.com' })).toMatch(/atlassian\.net/);
    expect(enableError({ ...base, enabled: false, dockyardUrl: 'https://u:p@dock.example.com' })).toMatch(/without a username/);
    expect(enableError({ ...base, dockyardUrl: 'not a url' })).toMatch(/http\(s\) URL/);
  });
});

describe('Jira settings test button', () => {
  it('ignores a result that arrives after the fields changed', async () => {
    let finish;
    api.testJiraSettings.mockImplementation(() => new Promise((r) => { finish = r; }));
    renderApp('/settings/jira');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Test connection' }));
    await user.type(screen.getByLabelText('Client ID'), 'X');
    finish({ ok: true, cloudId: 'c1' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Test connection' })).toBeEnabled());
    expect(screen.queryByText(/Connected to/)).not.toBeInTheDocument();
  });
});

describe('Jira environment types', () => {
  it('keeps overrides sorted, so changing one and back restores the same object', () => {
    const base = { prod: 'production', stage: 'staging' };
    const back = setEnvType(setEnvType(base, 'prod', ''), 'prod', 'production');
    expect(JSON.stringify(back)).toBe(JSON.stringify(base));
    expect(setEnvType(base, 'stage', '')).toEqual({ prod: 'production' });
    const proto = setEnvType({}, '__proto__', 'testing');
    expect(Object.keys(proto)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(proto)).toBe(Object.prototype);
  });

  it('saves an override per environment and Auto clears it', async () => {
    api.fetchJiraSettings.mockResolvedValue({ ...saved, envTypes: { stage: 'production' }, envTypeGuesses: { stage: 'staging', sso: 'unmapped' } });
    api.updateJiraSettings.mockResolvedValue(saved);
    renderApp('/settings/jira');
    const user = userEvent.setup();
    const sso = await screen.findByLabelText('sso');
    expect(sso).toHaveValue('');
    expect(screen.getByRole('option', { name: 'Auto (unmapped)' })).toBeInTheDocument();
    await user.selectOptions(sso, 'testing');
    await user.selectOptions(screen.getByLabelText('stage'), '');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(api.updateJiraSettings).toHaveBeenCalled());
    const sent = api.updateJiraSettings.mock.calls[0][0];
    expect(sent.envTypes).toEqual({ sso: 'testing' });
    expect(sent).not.toHaveProperty('envTypeGuesses');
  });
});

describe('Jira environment URLs', () => {
  it('saves trimmed URLs per environment and refuses bad ones', async () => {
    api.fetchJiraSettings.mockResolvedValue({ ...saved, envUrls: { prod: 'https://app.example.com', gone: 'https://old.example.com' }, envTypeGuesses: { stage: 'staging', prod: 'production' } });
    api.updateJiraSettings.mockResolvedValue(saved);
    renderApp('/settings/jira');
    const user = userEvent.setup();
    const stage = await screen.findByLabelText('URL for stage');
    expect(screen.getByLabelText('URL for prod')).toHaveValue('https://app.example.com');
    expect(screen.getByLabelText('URL for gone')).toHaveValue('https://old.example.com'); // a deleted env's URL is still listed
    await user.type(stage, 'ftp://x');
    expect(screen.getByText('URL for stage must be an http(s) URL without a username or password')).toBeInTheDocument();
    await user.clear(stage);
    await user.type(stage, ' https://stage.example.com ');
    await user.clear(screen.getByLabelText('URL for prod'));
    await user.clear(screen.getByLabelText('URL for gone'));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(api.updateJiraSettings).toHaveBeenCalled());
    expect(api.updateJiraSettings.mock.calls[0][0].envUrls).toEqual({ stage: 'https://stage.example.com' });
  });
});
