import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { addService } from '@/lib/api';
import { splitImage } from '@/lib/image';
import { qk } from '@/lib/queries';
import {
  MIDDLEWARES, buildPayload, emptyForm, envRow, isSecretKey, previewEnvLine, validateForm,
} from '@/features/env/addServiceForm';

const RESTART = ['always', 'unless-stopped', 'on-failure', 'no'];
const selectClass = 'h-8 w-full rounded-md border bg-card px-2 text-[13px]';

export function AddServiceDialog({ env, stackIdx, stackName, existing, open, onOpenChange }) {
  const qc = useQueryClient();
  const [form, setForm] = useState(emptyForm);
  const [cloneFrom, setCloneFrom] = useState('');
  // { body, preview }: the exact request body that was previewed and the server's answer.
  const [previewed, setPreviewed] = useState(null);
  const preview = previewed?.preview;
  // Bumped on every edit, so a dry run answered after an edit is dropped.
  const editSeq = useRef(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // Any edit drops the preview: Create only ever sends the body that was previewed.
  // `patch` is an object, or a function of the current form (so quick successive edits never
  // build on a stale render-time `form`).
  const update = (patch) => {
    editSeq.current += 1;
    setForm((f) => ({ ...f, ...(typeof patch === 'function' ? patch(f) : patch) }));
    setPreviewed(null);
  };
  const updateTraefik = (patch) => update((f) => ({ traefik: { ...f.traefik, ...patch } }));
  const updateRow = (i, patch) => update((f) => ({
    env: f.env.map((r, j) => (j === i ? { ...r, ...(typeof patch === 'function' ? patch(r) : patch) } : r)),
  }));
  // The secret default follows the key until the user flips the checkbox.
  const setRowKey = (i, key) => updateRow(i, (r) => (r.secretTouched ? { key } : { key, secret: isSecretKey(key) }));

  const loadClone = (src) => {
    setCloneFrom(src);
    const c = existing.find((x) => x.name === src);
    if (!c) return;
    // A digest (repo@sha256:... or repo:tag@sha256:...) is not a tag: drop it, then split the rest.
    // `repo:tag@digest` keeps its tag; a bare `repo@digest` leaves Tag for the user to fill.
    const image = c.image || '';
    const beforeDigest = image.includes('@') ? image.slice(0, image.indexOf('@')) : image;
    const { repo, tag } = splitImage(beforeDigest);
    const hasTag = beforeDigest.lastIndexOf(':') > beforeDigest.lastIndexOf('/');
    update({ repo, tag: image.includes('@') && !hasTag ? '' : tag, env: Object.entries(c.env || {}).map(([k, v]) => envRow(k, v)) });
  };

  const toggleMiddleware = (m, on) => {
    update((f) => {
      const set = new Set(f.traefik.middlewares);
      if (on) set.add(m); else set.delete(m);
      return { traefik: { ...f.traefik, middlewares: MIDDLEWARES.filter((x) => set.has(x)) } };
    });
  };

  const runPreview = async () => {
    const invalid = validateForm(form);
    if (invalid) return setError(invalid);
    const body = buildPayload(form);
    const seq = editSeq.current;
    setBusy(true);
    setError('');
    try {
      const r = await addService(env, stackIdx, { ...body, dryRun: true });
      if (seq === editSeq.current) setPreviewed({ body, preview: r.preview });
    } catch (err) {
      if (seq === editSeq.current) setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    const { body, preview: shown } = previewed;
    setBusy(true);
    setError('');
    try {
      // The snapshot makes the server refuse when the stack's files changed since the preview.
      const r = await addService(env, stackIdx, shown?.snapshot ? { ...body, snapshot: shown.snapshot } : body);
      toast.success(`${body.name} added to ${stackName} on ${env.toUpperCase()}${r?.note ? ` (${r.note})` : ''}`);
      qc.invalidateQueries({ queryKey: qk.containers(env) });
      onOpenChange(false);
    } catch (err) {
      setError(err.message);
      // The preview may no longer match the files (e.g. a stale snapshot): back to Preview.
      setPreviewed(null);
    } finally {
      setBusy(false);
    }
  };

  const submit = (e) => {
    e.preventDefault();
    if (busy) return;
    if (previewed) create(); else runPreview();
  };

  const t = form.traefik;
  const hasPrefix = !!t.pathPrefix.trim();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <form onSubmit={submit} className="space-y-3">
          <DialogHeader><DialogTitle>Add service to {stackName}</DialogTitle></DialogHeader>
          <fieldset disabled={busy} className="min-w-0 space-y-3">
          {existing.length > 0 && (
            <div className="space-y-1.5">
              <Label htmlFor="svc-clone">Start from an existing service (optional)</Label>
              <select id="svc-clone" className={selectClass} value={cloneFrom} onChange={(e) => loadClone(e.target.value)}>
                <option value="">—</option>
                {existing.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
              </select>
            </div>
          )}
          <div className="space-y-1.5"><Label htmlFor="svc-name">Service name</Label><Input id="svc-name" value={form.name} onChange={(e) => update({ name: e.target.value })} /></div>
          <div className="grid gap-3 sm:grid-cols-[1fr_12rem]">
            <div className="space-y-1.5"><Label htmlFor="svc-image">Image repository</Label><Input id="svc-image" placeholder="${IMAGE_HOST}/name" className="font-mono" value={form.repo} onChange={(e) => update({ repo: e.target.value })} /></div>
            <div className="space-y-1.5"><Label htmlFor="svc-tag">Tag</Label><Input id="svc-tag" placeholder="stage-12" className="font-mono" value={form.tag} onChange={(e) => update({ tag: e.target.value })} /></div>
          </div>
          <p className="text-xs text-muted-foreground">The tag is stored in the stack&apos;s .env as TAG_&lt;SERVICE&gt; and the compose file references it; when that .env cannot be used, the tag is written inline (the preview says why).</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="svc-restart">Restart policy</Label>
              <select id="svc-restart" className={selectClass} value={form.restart} onChange={(e) => update({ restart: e.target.value })}>
                {RESTART.map((r) => <option key={r}>{r}</option>)}
              </select>
            </div>
            <div className="space-y-1.5"><Label htmlFor="svc-ports">Ports (host:container, comma separated)</Label><Input id="svc-ports" placeholder="8080:80" value={form.ports} onChange={(e) => update({ ports: e.target.value })} /></div>
          </div>

          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Environment</legend>
            {form.env.map((row, i) => {
              const label = row.key.trim() || `row ${i + 1}`;
              return (
                <div key={i} className="flex flex-wrap items-center gap-2">
                  <Input aria-label={`Key ${i + 1}`} placeholder="KEY" className="w-44 font-mono text-xs" value={row.key} onChange={(e) => setRowKey(i, e.target.value)} />
                  <Input aria-label={`Value ${i + 1}`} placeholder="value" type={row.secret ? 'password' : 'text'} autoComplete="off" className="min-w-0 flex-1 font-mono text-xs" value={row.value} onChange={(e) => updateRow(i, { value: e.target.value })} />
                  <label className="flex items-center gap-1.5 text-xs">
                    <Checkbox aria-label={`Store ${label} in .env`} checked={row.secret} onCheckedChange={(c) => updateRow(i, { secret: c === true, secretTouched: true })} />
                    secret (.env)
                  </label>
                  <Button type="button" variant="ghost" size="sm" aria-label={`Remove ${label}`} onClick={() => update((f) => ({ env: f.env.filter((_, j) => j !== i) }))}>✕</Button>
                </div>
              );
            })}
            <Button type="button" variant="outline" size="sm" onClick={() => update((f) => ({ env: [...f.env, envRow()] }))}>Add variable</Button>
            <p className="text-xs text-muted-foreground">Secret values go to .env as &lt;SERVICE&gt;_&lt;KEY&gt;; the others are written inline in the compose file.</p>
          </fieldset>

          <fieldset className="space-y-2 rounded-md border p-3">
            <label className="flex items-center gap-2 text-sm font-medium">
              <Checkbox aria-label="Route through Traefik" checked={t.enabled} onCheckedChange={(c) => updateTraefik({ enabled: c === true })} />
              Route through Traefik
            </label>
            {!t.enabled && <p className="text-xs text-muted-foreground">Off: internal service, no Traefik labels.</p>}
            {t.enabled && (
              <div className="space-y-2">
                <div className="space-y-1.5"><Label htmlFor="svc-hosts">Hosts (comma separated)</Label><Input id="svc-hosts" placeholder="beta.stage.namaa.io" className="font-mono" value={t.hosts} onChange={(e) => updateTraefik({ hosts: e.target.value })} /></div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5"><Label htmlFor="svc-prefix">Path prefix (optional)</Label><Input id="svc-prefix" placeholder="/api/" className="font-mono" value={t.pathPrefix} onChange={(e) => updateTraefik({ pathPrefix: e.target.value })} /></div>
                  <div className="space-y-1.5"><Label htmlFor="svc-port">Container port</Label><Input id="svc-port" inputMode="numeric" placeholder="8080" value={t.port} onChange={(e) => updateTraefik({ port: e.target.value })} /></div>
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                  {MIDDLEWARES.map((m) => {
                    const disabled = m === 'strip-api@file' && !hasPrefix;
                    return (
                      <label key={m} className="flex items-center gap-1.5 font-mono text-xs">
                        <Checkbox aria-label={m} disabled={disabled} checked={!disabled && t.middlewares.includes(m)} onCheckedChange={(c) => toggleMiddleware(m, c === true)} />
                        {m}
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </fieldset>

          <p className="text-xs text-muted-foreground">container_name and the com.dockyard.managed=true label are added automatically.</p>
          </fieldset>
          {/* Always rendered so screen readers announce the preview when it appears. */}
          <div aria-live="polite">
          {preview && (
            <section aria-label="Preview" className="space-y-2">
              <h3 className="text-sm font-medium">docker-compose.yml</h3>
              <pre className="overflow-x-auto rounded-md border bg-muted p-2 font-mono text-xs">{preview.yaml}</pre>
              {preview.env.length > 0 && (
                <>
                  <h3 className="text-sm font-medium">.env</h3>
                  <pre className="overflow-x-auto rounded-md border bg-muted p-2 font-mono text-xs">
                    {preview.env.map((l) => `${previewEnvLine(l)}${l.reused ? '   # already set, reused' : ''}`).join('\n')}
                  </pre>
                </>
              )}
              {preview.note && <p className="text-xs text-muted-foreground">{preview.note}</p>}
            </section>
          )}
          </div>
          {error && <p role="alert" className="text-xs text-bad">{error}</p>}
          <DialogFooter>
            <Button type="submit" disabled={busy}>
              {preview ? (busy ? 'Creating…' : 'Create service') : (busy ? 'Checking…' : 'Preview')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
