import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, within, waitFor, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import { renderWithProviders } from '@/test/renderWithProviders';
import { AddServiceDialog } from '@/features/env/AddServiceDialog';

vi.mock('@/lib/api');

const SECRET = 'hunter2-very-secret';
const previewResponse = {
  ok: true,
  preview: {
    yaml: 'beta-backend:\n  image: ${IMAGE_HOST}/namaa-web-apis:${TAG_BETA_BACKEND}\n',
    // The server masks too; the dialog must not rely on it.
    env: [
      { name: 'TAG_BETA_BACKEND', line: 'TAG_BETA_BACKEND=stage-12', secret: false, reused: false },
      { name: 'BETA_BACKEND_DB_PASSWORD', line: `BETA_BACKEND_DB_PASSWORD=${SECRET}`, secret: true, reused: false },
    ],
  },
};

const existing = [
  { name: 'web', image: 'reg.example:5000/web:prod-3', env: { TZ: 'UTC', API_TOKEN: 't' } },
  { name: 'pinned', image: 'reg/pinned@sha256:abc123', env: {} },
  { name: 'tagpinned', image: 'reg.example:5000/app:1.2@sha256:def456', env: {} },
];
const renderDialog = (props = {}) => {
  const onOpenChange = vi.fn();
  renderWithProviders(<AddServiceDialog env="stage" stackIdx={0} stackName="Main" existing={existing} open onOpenChange={onOpenChange} {...props} />);
  return { dialog: screen.getByRole('dialog'), onOpenChange, user: userEvent.setup({ delay: null }) };
};

async function fillBasics(user, dialog) {
  await user.type(within(dialog).getByLabelText('Service name'), 'beta-backend');
  await user.type(within(dialog).getByLabelText('Image repository'), 'reg/namaa-web-apis');
  await user.type(within(dialog).getByLabelText('Tag'), 'stage-12');
}

beforeEach(() => {
  vi.resetAllMocks();
  api.addService.mockImplementation(async (_e, _i, body) => (body.dryRun ? previewResponse : { ok: true }));
});

describe('AddServiceDialog', { timeout: 20000 }, () => {
  it('previews first, masks secrets in the preview, then creates with the same payload', async () => {
    const { dialog, user, onOpenChange } = renderDialog();
    await fillBasics(user, dialog);
    await user.click(within(dialog).getByRole('button', { name: 'Add variable' }));
    await user.type(within(dialog).getByLabelText('Key 1'), 'DB_PASSWORD');
    await user.type(within(dialog).getByLabelText('Value 1'), SECRET);
    expect(within(dialog).getByRole('checkbox', { name: 'Store DB_PASSWORD in .env' })).toBeChecked();
    expect(within(dialog).getByLabelText('Value 1')).toHaveAttribute('type', 'password');

    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    const preview = await within(dialog).findByRole('region', { name: 'Preview' });
    expect(preview).toHaveTextContent('TAG_BETA_BACKEND=stage-12');
    expect(preview).toHaveTextContent('BETA_BACKEND_DB_PASSWORD=********');
    expect(preview.textContent).not.toContain(SECRET);
    expect(api.addService).toHaveBeenCalledTimes(1);
    const expected = {
      name: 'beta-backend', image: 'reg/namaa-web-apis', tag: 'stage-12', restart: 'always', ports: [],
      environment: [{ key: 'DB_PASSWORD', value: SECRET, secret: true }],
    };
    expect(api.addService).toHaveBeenLastCalledWith('stage', 0, { ...expected, dryRun: true });

    await user.click(within(dialog).getByRole('button', { name: 'Create service' }));
    await waitFor(() => expect(api.addService).toHaveBeenLastCalledWith('stage', 0, expected));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('lets the user keep a credential-looking key inline, and drops the preview on any edit', async () => {
    const { dialog, user } = renderDialog();
    await fillBasics(user, dialog);
    await user.click(within(dialog).getByRole('button', { name: 'Add variable' }));
    await user.type(within(dialog).getByLabelText('Key 1'), 'PUBLIC_KEY_URL');
    await user.type(within(dialog).getByLabelText('Value 1'), 'https://x');
    await user.click(within(dialog).getByRole('checkbox', { name: 'Store PUBLIC_KEY_URL in .env' }));
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    await within(dialog).findByRole('region', { name: 'Preview' });
    expect(api.addService.mock.calls[0][2].environment).toEqual([{ key: 'PUBLIC_KEY_URL', value: 'https://x', secret: false }]);

    await user.type(within(dialog).getByLabelText('Tag'), 'b');
    expect(within(dialog).queryByRole('region', { name: 'Preview' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Preview' })).toBeInTheDocument();
  });

  it('builds the Traefik section: body-limit on by default, strip-api only with a path prefix', async () => {
    const { dialog, user } = renderDialog();
    await fillBasics(user, dialog);
    expect(within(dialog).queryByLabelText(/Hosts/)).toBeNull();
    await user.click(within(dialog).getByRole('checkbox', { name: 'Route through Traefik' }));
    expect(within(dialog).getByRole('checkbox', { name: 'body-limit@file' })).toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: 'strip-api@file' })).toBeDisabled();

    await user.type(within(dialog).getByLabelText('Hosts (comma separated)'), 'beta.stage.namaa.io, origin.beta.stage.namaa.io');
    await user.type(within(dialog).getByLabelText('Path prefix (optional)'), '/api/');
    await user.type(within(dialog).getByLabelText('Container port'), '9901');
    const strip = within(dialog).getByRole('checkbox', { name: 'strip-api@file' });
    expect(strip).toBeEnabled();
    await user.click(strip);
    await user.click(within(dialog).getByRole('checkbox', { name: 'cors-open@file' }));
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(api.addService).toHaveBeenCalled());
    expect(api.addService.mock.calls[0][2].traefik).toEqual({
      hosts: ['beta.stage.namaa.io', 'origin.beta.stage.namaa.io'],
      pathPrefix: '/api/',
      port: 9901,
      middlewares: ['cors-open@file', 'body-limit@file', 'strip-api@file'],
    });
  });

  it('refuses an invalid form without calling the server', async () => {
    const { dialog, user } = renderDialog();
    await fillBasics(user, dialog);
    await user.click(within(dialog).getByRole('checkbox', { name: 'Route through Traefik' }));
    await user.type(within(dialog).getByLabelText('Hosts (comma separated)'), 'beta.stage.namaa.io');
    await user.type(within(dialog).getByLabelText('Container port'), '70000');
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    expect(await within(dialog).findByText(/1 to 65535/)).toBeInTheDocument();

    await user.clear(within(dialog).getByLabelText('Container port'));
    await user.type(within(dialog).getByLabelText('Container port'), '80');
    await user.clear(within(dialog).getByLabelText('Hosts (comma separated)'));
    await user.type(within(dialog).getByLabelText('Hosts (comma separated)'), 'bad host');
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    expect(await within(dialog).findByText(/invalid host bad host/)).toBeInTheDocument();
    expect(api.addService).not.toHaveBeenCalled();
  });

  it('starts from an existing service: repo and tag split, secret defaults applied', async () => {
    const { dialog, user } = renderDialog();
    await user.selectOptions(within(dialog).getByLabelText(/Start from an existing service/), 'web');
    expect(within(dialog).getByLabelText('Image repository')).toHaveValue('reg.example:5000/web');
    expect(within(dialog).getByLabelText('Tag')).toHaveValue('prod-3');
    expect(within(dialog).getByRole('checkbox', { name: 'Store TZ in .env' })).not.toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: 'Store API_TOKEN in .env' })).toBeChecked();
  });

  it('shows a server refusal from the preview', async () => {
    api.addService.mockRejectedValue(new Error('TAG_BETA_BACKEND is already set in .env to a different value; nothing was written.'));
    const { dialog, user } = renderDialog();
    await fillBasics(user, dialog);
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    expect(await within(dialog).findByText(/TAG_BETA_BACKEND is already set/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Create service' })).toBeNull();
  });

  it('goes back to Preview when Create is refused (e.g. the files changed since the preview)', async () => {
    api.addService.mockImplementation(async (_e, _i, body) => {
      if (body.dryRun) return { ok: true, preview: { ...previewResponse.preview, snapshot: 'old' } };
      throw new Error("The stack's files changed since the preview; nothing was written. Preview again");
    });
    const { dialog, user, onOpenChange } = renderDialog();
    await fillBasics(user, dialog);
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    await user.click(await within(dialog).findByRole('button', { name: 'Create service' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/files changed since the preview/);
    expect(within(dialog).queryByRole('region', { name: 'Preview' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Preview' })).toBeEnabled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    // a new preview, then Create again
    api.addService.mockImplementation(async (_e, _i, body) => (body.dryRun ? { ok: true, preview: { ...previewResponse.preview, snapshot: 'new' } } : { ok: true }));
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    await user.click(await within(dialog).findByRole('button', { name: 'Create service' }));
    await waitFor(() => expect(api.addService).toHaveBeenLastCalledWith('stage', 0, expect.objectContaining({ snapshot: 'new' })));
  });

  it('shows why the tag is written inline', async () => {
    api.addService.mockImplementation(async (_e, _i, body) => (body.dryRun
      ? { ok: true, preview: { yaml: 'x: {}', env: [], note: 'The tag is written inline (image: reg/namaa-web-apis:stage-12) because service legacy loads it through env_file, so every new .env variable would reach it too.' } }
      : { ok: true }));
    const { dialog, user } = renderDialog();
    await fillBasics(user, dialog);
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    expect(await within(dialog).findByRole('region', { name: 'Preview' })).toHaveTextContent(/The tag is written inline \(image: reg\/namaa-web-apis:stage-12\) because service legacy loads it through env_file/);
  });
  it('disables the form while a preview runs and drops a preview answered after an edit', async () => {
    let answer;
    api.addService.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const { dialog, user } = renderDialog();
    await fillBasics(user, dialog);
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    const tag = within(dialog).getByLabelText('Tag');
    expect(tag).toBeDisabled();
    expect(within(dialog).getByLabelText('Service name')).toBeDisabled();
    expect(within(dialog).getByRole('checkbox', { name: 'Route through Traefik' })).toBeDisabled();
    // An edit that still gets through (e.g. programmatic) makes the pending answer stale.
    fireEvent.change(tag, { target: { value: 'stage-13' } });
    await act(async () => answer(previewResponse));
    await waitFor(() => expect(tag).toBeEnabled());
    expect(within(dialog).queryByRole('region', { name: 'Preview' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Preview' })).toBeInTheDocument();
    expect(api.addService).toHaveBeenCalledTimes(1);
  });

  it('creates with exactly the body that was previewed, and shows the .env permission note', async () => {
    api.addService.mockImplementation(async (_e, _i, body) => (body.dryRun
      ? { ok: true, preview: { ...previewResponse.preview, note: '.env was mode 644; it will be set to 600 because it now holds secrets', snapshot: 'abc123' } }
      : { ok: true }));
    const { dialog, user } = renderDialog();
    await fillBasics(user, dialog);
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    const preview = await within(dialog).findByRole('region', { name: 'Preview' });
    expect(preview).toHaveTextContent('it will be set to 600');
    const { dryRun, ...previewedBody } = api.addService.mock.calls[0][2];
    expect(dryRun).toBe(true);
    await user.click(within(dialog).getByRole('button', { name: 'Create service' }));
    await waitFor(() => expect(api.addService).toHaveBeenCalledTimes(2));
    // the previewed body, plus the preview's snapshot so the server can refuse if the files changed
    expect(api.addService.mock.calls[1][2]).toEqual({ ...previewedBody, snapshot: 'abc123' });
  });

  it('leaves Tag empty when starting from a digest-pinned image', async () => {
    const { dialog, user } = renderDialog();
    await user.selectOptions(within(dialog).getByLabelText(/Start from an existing service/), 'pinned');
    expect(within(dialog).getByLabelText('Image repository')).toHaveValue('reg/pinned');
    expect(within(dialog).getByLabelText('Tag')).toHaveValue('');
  });

  it('keeps the tag and drops the digest for a name:tag@sha256 image', async () => {
    const { dialog, user } = renderDialog();
    await user.selectOptions(within(dialog).getByLabelText(/Start from an existing service/), 'tagpinned');
    expect(within(dialog).getByLabelText('Image repository')).toHaveValue('reg.example:5000/app');
    expect(within(dialog).getByLabelText('Tag')).toHaveValue('1.2');
  });

  it('announces errors as alerts', async () => {
    const { dialog, user } = renderDialog();
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Service name/);
  });
});
