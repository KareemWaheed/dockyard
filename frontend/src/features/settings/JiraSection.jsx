import { useRef, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { fetchJiraSettings, testJiraSettings, updateJiraSettings } from '@/lib/api';
import { Card, Field, LoadError, LoadingList, SaveBar, SectionHeader, SwitchField, useConfigDraft } from '@/features/settings/ui';

// Server shape: { enabled, site, clientId, hasSecret, dockyardUrl, projectKeys[], envTypes{}, envUrls{}, envTypeGuesses{} }.
// The secret is write-only: blank means "keep the saved one".
const fromServer = (d) => ({
  enabled: !!d?.enabled,
  site: d?.site || '',
  clientId: d?.clientId || '',
  clientSecret: '',
  hasSecret: !!d?.hasSecret,
  dockyardUrl: d?.dockyardUrl || '',
  projectKeys: (d?.projectKeys || []).join(', '),
  envTypes: d?.envTypes || {},
  envUrls: d?.envUrls || {},
  envTypeGuesses: d?.envTypeGuesses || {},
});
const toServer = ({ hasSecret, clientSecret, envTypeGuesses, envUrls, ...rest }) => ({
  ...rest,
  envUrls: Object.fromEntries(Object.entries(envUrls).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v)),
  ...(clientSecret ? { clientSecret } : {}),
});

// Sets or clears one env URL, keys sorted like the server's (see setEnvType).
export function setEnvUrl(envUrls, env, url) {
  const entries = Object.entries(envUrls).filter(([k]) => k !== env);
  if (url) entries.push([env, url]);
  return Object.fromEntries(entries.sort(([x], [y]) => x.localeCompare(y)));
}

export const ENV_TYPES = ['production', 'staging', 'testing', 'development', 'unmapped'];

// Sets or clears (type '') one override; keys stay sorted like the server's, so
// changing a type and changing it back doesn't leave the form "unsaved".
export function setEnvType(envTypes, env, type) {
  // Built from entries (not obj[env] = ...), so an env named "__proto__" is a plain key.
  const entries = Object.entries(envTypes).filter(([k]) => k !== env);
  if (type) entries.push([env, type]);
  return Object.fromEntries(entries.sort(([x], [y]) => x.localeCompare(y)));
}

function isDockyardUrl(url) {
  try {
    const u = new URL(url);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
  } catch {
    return false;
  }
}

// Mirrors the server's rules so Save explains itself instead of failing.
export function enableError(d) {
  if (!d) return '';
  const site = d.site.trim().toLowerCase();
  const url = d.dockyardUrl.trim();
  if (site && !/^[a-z0-9][a-z0-9-]*\.atlassian\.net$/.test(site)) return 'Jira site must look like your-site.atlassian.net';
  if (url && !isDockyardUrl(url)) return 'Dockyard URL must be an http(s) URL without a username or password';
  const badEnv = Object.entries(d.envUrls || {}).find(([, v]) => v.trim() && (v.trim().length > 2000 || !isDockyardUrl(v.trim())));
  if (badEnv) return `URL for ${badEnv[0]} must be an http(s) URL without a username or password`;
  if (!d.enabled) return '';
  const missing = [
    !site && 'site',
    !d.clientId.trim() && 'client ID',
    !d.clientSecret.trim() && !d.hasSecret && 'secret',
    !url && 'Dockyard URL',
  ].filter(Boolean);
  return missing.length ? `To enable reporting, fill in: ${missing.join(', ')}` : '';
}

export default function JiraSection() {
  const { q, draft, setDraft, dirty, save, saving } = useConfigDraft('jira', {
    label: 'Jira settings', fromServer, toServer, fetchFn: fetchJiraSettings, updateFn: updateJiraSettings,
  });
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null); // { ok, text }
  // Bumped on every edit, so a test that finishes after the fields changed is ignored.
  const testGen = useRef(0);
  const set = (k) => (e) => {
    testGen.current++;
    setDraft((d) => ({ ...d, [k]: e.target.value }));
    setTestResult(null);
  };

  const test = async () => {
    const gen = ++testGen.current;
    setTesting(true);
    setTestResult(null);
    try {
      const r = await testJiraSettings({ site: draft.site, clientId: draft.clientId, clientSecret: draft.clientSecret || undefined });
      if (gen === testGen.current) setTestResult({ ok: true, text: `Connected to ${draft.site} (cloud ID ${r.cloudId})` });
    } catch (err) {
      if (gen === testGen.current) setTestResult({ ok: false, text: `Test failed: ${err.message}` });
    } finally {
      setTesting(false);
    }
  };

  return (
    <>
      <SectionHeader
        title="Jira"
        description="Report builds and deployments to Jira Cloud so they appear in each ticket's Development panel. A build is linked to every ticket key in its branch name and in the commits since the last build it descends from; a deployment, to every ticket since the commit last deployed to that container in that environment."
      />
      {q.isError ? <LoadError what="Jira settings" error={q.error} /> : !draft ? <LoadingList /> : (
        <div className="space-y-4">
          <Card>
            <SwitchField id="jira-enabled" label="Report builds and deployments to Jira" checked={draft.enabled} onCheckedChange={(v) => { setDraft((d) => ({ ...d, enabled: v })); setTestResult(null); }} />
          </Card>
          <Card className="grid gap-4 sm:grid-cols-2">
            <Field label="Jira site" htmlFor="jira-site" hint="e.g. your-site.atlassian.net">
              <Input id="jira-site" className="h-10 font-mono" placeholder="your-site.atlassian.net" value={draft.site} onChange={set('site')} />
            </Field>
            <Field label="Dockyard URL" htmlFor="jira-dockyard" hint="Public address of this Dockyard; Jira links each build here.">
              <Input id="jira-dockyard" className="h-10 font-mono" placeholder="https://dockyard.example.com" value={draft.dockyardUrl} onChange={set('dockyardUrl')} />
            </Field>
            <Field label="Client ID" htmlFor="jira-client-id" hint="From Jira settings → Apps → OAuth credentials (Builds and Deployments permissions).">
              <Input id="jira-client-id" className="h-10 font-mono" autoComplete="off" value={draft.clientId} onChange={set('clientId')} />
            </Field>
            <Field label="Secret" htmlFor="jira-secret" hint={draft.hasSecret ? 'Saved. Leave blank to keep it.' : undefined}>
              <Input id="jira-secret" type="password" className="h-10 font-mono" autoComplete="new-password" value={draft.clientSecret} onChange={set('clientSecret')} />
            </Field>
            <Field label="Jira project keys" htmlFor="jira-keys" className="sm:col-span-2" hint="Optional, comma-separated (e.g. SI, DNWL). Only these keys are linked; leave blank to link any key-shaped text.">
              <Input id="jira-keys" className="h-10 font-mono" placeholder="SI, DNWL" value={draft.projectKeys} onChange={set('projectKeys')} />
            </Field>
            <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
              <Button type="button" variant="outline" className="h-10" disabled={testing || !draft.site || !draft.clientId} onClick={test}>
                {testing ? 'Testing…' : 'Test connection'}
              </Button>
              {testResult && (
                <p role="status" className={testResult.ok ? 'flex items-center gap-2 text-sm text-ok' : 'text-sm text-bad'}>
                  {testResult.ok && <CheckCircle2 className="size-4" aria-hidden="true" />} {testResult.text}
                </p>
              )}
            </div>
          </Card>
          {(Object.keys(draft.envTypeGuesses).length > 0 || Object.keys(q.data?.envUrls || {}).length > 0) && (
            <Card>
              <h3 className="mb-1 text-sm font-semibold">Environment URLs</h3>
              <p className="mb-3 text-xs text-muted-foreground">Where each environment's deployments link in Jira. A stack's own Public URL (Settings → Servers) wins; leave blank to link to Dockyard.</p>
              <ul className="grid gap-3 sm:grid-cols-2">
                {/* Current envs plus any with a *saved* URL (e.g. a deleted env), so every stored URL can be cleared; from the saved settings, so a row does not vanish while its text is cleared. */}
                {[...new Set([...Object.keys(draft.envTypeGuesses), ...Object.keys(q.data?.envUrls || {})])].sort().map((env) => (
                  <li key={env}>
                    <Field label={`URL for ${env}`} htmlFor={`jira-url-${env}`}>
                      <Input
                        id={`jira-url-${env}`}
                        className="h-10 font-mono"
                        placeholder="https://…"
                        value={Object.hasOwn(draft.envUrls, env) ? draft.envUrls[env] : ''}
                        onChange={(e) => setDraft((d) => ({ ...d, envUrls: setEnvUrl(d.envUrls, env, e.target.value) }))}
                      />
                    </Field>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          {Object.keys(draft.envTypeGuesses).length > 0 && (
            <Card>
              <h3 className="mb-1 text-sm font-semibold">Environment types</h3>
              <p className="mb-3 text-xs text-muted-foreground">How each environment appears in Jira. Auto guesses from the name.</p>
              <ul className="grid gap-3 sm:grid-cols-2">
                {Object.keys(draft.envTypeGuesses).sort().map((env) => (
                  <li key={env}>
                    <Field label={env} htmlFor={`jira-env-${env}`}>
                      <NativeSelect
                        id={`jira-env-${env}`}
                        value={draft.envTypes[env] || ''}
                        onChange={(e) => setDraft((d) => ({ ...d, envTypes: setEnvType(d.envTypes, env, e.target.value) }))}
                      >
                        <option value="">Auto ({draft.envTypeGuesses[env]})</option>
                        {ENV_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                      </NativeSelect>
                    </Field>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      )}
      {draft && <SaveBar dirty={dirty} saving={saving} onSave={() => save()} error={enableError(draft)} />}
    </>
  );
}
