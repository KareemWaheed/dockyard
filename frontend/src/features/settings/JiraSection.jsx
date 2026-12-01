import { useRef, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { useEnvKeys } from '@/lib/queries';
import { fetchJiraSettings, testJiraSettings, updateJiraSettings } from '@/lib/api';
import { Card, Field, LoadError, LoadingList, SaveBar, SectionHeader, SwitchField, useConfigDraft } from '@/features/settings/ui';

// Server shape: { enabled, site, clientId, hasSecret, dockyardUrl, projectKeys[], envTypes{} }.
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
});

export const ENV_TYPES = ['production', 'staging', 'testing', 'development', 'unmapped'];

// Mirrors the server's guess (services/jira.js environmentType) for the "Auto" label.
export function guessEnvType(envKey) {
  const k = String(envKey).toLowerCase();
  const has = (words) => new RegExp(`(^|[^a-z])(${words})([^a-z]|$)`).test(k);
  if (has('stg|stage|staging|preprod|pre-prod|uat')) return 'staging';
  if (has('prod|production|live')) return 'production';
  if (has('test|testing|qa')) return 'testing';
  if (has('dev|develop|development')) return 'development';
  return 'unmapped';
}
const toServer = ({ hasSecret, clientSecret, ...rest }) => ({ ...rest, ...(clientSecret ? { clientSecret } : {}) });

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
  const envKeys = useEnvKeys({ includeDisabled: true });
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
        description="Report builds and deployments to Jira Cloud so they appear in each ticket's Development panel. A build is linked to every ticket key in its branch name and in the commits since the last build it descends from; a deployment, to every ticket since the commit last deployed to that environment."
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
          {envKeys.length > 0 && (
            <Card>
              <h3 className="mb-1 text-sm font-semibold">Environment types</h3>
              <p className="mb-3 text-xs text-muted-foreground">How each environment appears in Jira. Auto guesses from the name.</p>
              <ul className="grid gap-3 sm:grid-cols-2">
                {envKeys.map((env) => (
                  <li key={env}>
                    <Field label={env} htmlFor={`jira-env-${env}`}>
                      <NativeSelect
                        id={`jira-env-${env}`}
                        value={draft.envTypes[env] || ''}
                        onChange={(e) => setDraft((d) => {
                          const next = { ...d.envTypes };
                          if (e.target.value) next[env] = e.target.value;
                          else delete next[env];
                          return { ...d, envTypes: next };
                        })}
                      >
                        <option value="">Auto ({guessEnvType(env)})</option>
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
