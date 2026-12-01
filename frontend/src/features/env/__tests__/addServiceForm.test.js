import { describe, it, expect } from 'vitest';
import { buildPayload, emptyForm, envRow, isSecretKey, previewEnvLine, validateForm } from '@/features/env/addServiceForm';

const form = (patch = {}) => ({ ...emptyForm(), name: 'beta-backend', repo: '${IMAGE_HOST}/namaa-web-apis', tag: 'stage-12', ...patch });
const traefik = (patch = {}) => ({ ...emptyForm().traefik, enabled: true, hosts: 'beta.stage.namaa.io', port: '9901', ...patch });

describe('isSecretKey', () => {
  it('defaults keys that look like credentials to .env', () => {
    for (const k of ['DB_PASSWORD', 'JWT_SECRET', 'API_KEY', 'GITHUB_TOKEN', 'SENTRY_DSN', 'db_pass']) expect(isSecretKey(k)).toBe(true);
    for (const k of ['TZ', 'SPRING_PROFILES_ACTIVE', '']) expect(isSecretKey(k)).toBe(false);
  });
});

describe('validateForm', () => {
  it('accepts a complete form', () => {
    expect(validateForm(form())).toBeNull();
    expect(validateForm(form({ traefik: traefik({ pathPrefix: '/api/' }) }))).toBeNull();
  });

  it.each([
    [{ name: '' }, /Service name/],
    [{ name: '-x' }, /Service name/],
    [{ repo: '' }, /Image repository is required/],
    [{ repo: 'reg/app:1' }, /without a tag/],
    [{ tag: '' }, /Tag:/],
    [{ tag: 'a b' }, /Tag:/],
    [{ env: [envRow('1BAD', 'x')] }, /Invalid environment key: 1BAD/],
    [{ env: [envRow('A', '1'), envRow('A', '2')] }, /given twice/],
    [{ env: [{ ...envRow('PASS', 'a\nb') }] }, /newline/],
    [{ name: '1app', env: [envRow('DB_PASSWORD', 'x')] }, /starting with a digit/],
    [{ traefik: traefik({ hosts: ' ' }) }, /at least one host/],
    [{ traefik: traefik({ hosts: 'ok.example.com, bad_host' }) }, /invalid host bad_host/],
    [{ traefik: traefik({ port: '0' }) }, /1 to 65535/],
    [{ traefik: traefik({ port: '65536' }) }, /1 to 65535/],
    [{ traefik: traefik({ port: '80a' }) }, /1 to 65535/],
    [{ traefik: traefik({ pathPrefix: 'api' }) }, /path prefix/],
    [{ name: 'my.app', traefik: traefik() }, /cannot contain a dot/],
  ])('refuses %j', (patch, re) => {
    expect(validateForm(form(patch))).toMatch(re);
  });

  it('ignores Traefik fields while the section is off', () => {
    expect(validateForm(form({ traefik: { ...traefik({ port: 'x' }), enabled: false } }))).toBeNull();
  });
});

describe('buildPayload', () => {
  it('sends the repo, tag, env rows with their secret flag, and the Traefik section', () => {
    const body = buildPayload(form({
      ports: '8080:80, 9000:9000',
      env: [envRow('TZ', 'UTC'), envRow('DB_PASSWORD', 'p$ss'), envRow('', '')],
      traefik: traefik({
        hosts: 'beta.stage.namaa.io, origin.beta.stage.namaa.io', pathPrefix: '/api/',
        middlewares: ['strip-api@file', 'body-limit@file', 'cors-open@file'],
      }),
    }));
    expect(body).toEqual({
      name: 'beta-backend',
      image: '${IMAGE_HOST}/namaa-web-apis',
      tag: 'stage-12',
      restart: 'always',
      ports: ['8080:80', '9000:9000'],
      environment: [{ key: 'TZ', value: 'UTC', secret: false }, { key: 'DB_PASSWORD', value: 'p$ss', secret: true }],
      traefik: {
        hosts: ['beta.stage.namaa.io', 'origin.beta.stage.namaa.io'],
        pathPrefix: '/api/',
        port: 9901,
        middlewares: ['cors-open@file', 'body-limit@file', 'strip-api@file'],
      },
    });
  });

  it('has no traefik key for an internal service and drops strip-api without a prefix', () => {
    expect(buildPayload(form())).not.toHaveProperty('traefik');
    expect(buildPayload(form({ traefik: traefik({ middlewares: ['body-limit@file', 'strip-api@file'] }) })).traefik.middlewares).toEqual(['body-limit@file']);
  });
});

describe('previewEnvLine', () => {
  it('masks secret lines even when the server sent the value', () => {
    expect(previewEnvLine({ name: 'A_PASS', line: 'A_PASS=hunter2', secret: true })).toBe('A_PASS=********');
    expect(previewEnvLine({ name: 'TAG_A', line: 'TAG_A=1', secret: false })).toBe('TAG_A=1');
  });
});
