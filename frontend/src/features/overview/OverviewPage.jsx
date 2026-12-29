import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { PageHeader } from '@/app/PageHeader';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { isServerEnabled, useAllEnvs, useServers } from '@/lib/queries';
import { usePref } from '@/lib/storage';
import { useNow } from '@/lib/useNow';
import { cn } from '@/lib/utils';
import { useDrawer } from '@/features/container/useDrawer';
import { buildMatrix } from '@/features/overview/buildMatrix';
import { OverviewMatrix } from '@/features/overview/OverviewMatrix';

function Toggle({ id, label, checked, onChange }) {
  return (
    <div className="flex items-center gap-2 rounded-md border bg-card px-2.5 py-1.5">
      <Checkbox id={id} checked={checked} onCheckedChange={(v) => onChange(v === true)} />
      <Label htmlFor={id} className="text-[13px] font-normal">{label}</Label>
    </div>
  );
}

// Keep the seconds ticker local: it should never re-sort services or redraw the grid.
function RefreshButton({ oldest, fetching }) {
  const qc = useQueryClient();
  const now = useNow(1000);
  const age = oldest ? Math.max(0, Math.round((now - oldest) / 1000)) : null;
  return (
    <Button
      variant="outline"
      size="sm"
      aria-label="Refresh all environments"
      title="Time since the oldest successful refresh"
      onClick={() => qc.refetchQueries({ queryKey: ['containers'], type: 'active' })}
    >
      <RefreshCw className={cn('size-3.5', fetching && 'animate-spin')} />
      {age === null ? '—' : `${age}s`}
    </Button>
  );
}

function CoverageWarning({ affected }) {
  return (
    <div role="status" className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border bg-card p-3 text-[13px]">
      <span className="font-medium">Incomplete results</span>
      {affected.map(({ env, state }) => (
        <Link key={env} to={`/env/${encodeURIComponent(env)}`} className="text-primary underline underline-offset-2">
          {env.toUpperCase()} · {state === 'partial' ? 'stack errors' : state}
        </Link>
      ))}
    </div>
  );
}

export default function OverviewPage() {
  const servers = useServers();
  const results = useAllEnvs();
  const [filter, setFilter] = useState('');
  const [onlyDiff, setOnlyDiff] = usePref('onlyDifferences', false);
  const [showUnmanaged, setShowUnmanaged] = usePref('showUnmanaged', false);
  const { openDrawer } = useDrawer();
  const filterRef = useRef(null);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === '/' && !['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) {
        e.preventDefault();
        filterRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  if (servers.isError && !servers.data) {
    return (
      <>
        <PageHeader title="Overview" />
        <div role="alert" className="space-y-3 p-6 text-center">
          <p>Couldn't load the server list.</p>
          <Button variant="outline" disabled={servers.isFetching} onClick={() => servers.refetch()}>Retry</Button>
        </div>
      </>
    );
  }

  if (servers.isSuccess && servers.data.length === 0) {
    return (
      <>
        <PageHeader title="Overview" />
        <div className="p-6">
          <div className="mx-auto max-w-md rounded-xl border bg-card p-6 text-center">
            <p className="mb-1 text-[15px] font-semibold">No servers yet</p>
            <p className="mb-4 text-muted-foreground">Dockyard connects to your servers over SSH and reads their compose files.</p>
            <Button asChild><Link to="/settings/servers">Add your first server</Link></Button>
          </div>
        </div>
      </>
    );
  }

  if (servers.isSuccess && !servers.data.some(isServerEnabled)) {
    return (
      <>
        <PageHeader title="Overview" />
        <div className="p-6">
          <div className="mx-auto max-w-md rounded-xl border bg-card p-6 text-center">
            <p className="mb-1 text-[15px] font-semibold">All servers are disabled</p>
            <p className="mb-4 text-muted-foreground">Turn one back on to see its containers here.</p>
            <Button asChild><Link to="/settings/servers">Manage servers</Link></Button>
          </div>
        </div>
      </>
    );
  }

  const matrix = buildMatrix(results, { showUnmanaged });
  const affected = matrix.envs.filter(({ state }) => !['ok', 'loading'].includes(state));
  const needle = filter.trim().toLowerCase();
  const rows = matrix.rows
    .filter((r) => r.service.toLowerCase().includes(needle))
    .filter((r) => !onlyDiff || Object.keys(r.drift).length > 0);
  const updated = results.map((r) => r.dataUpdatedAt).filter(Boolean);
  const oldest = updated.length ? Math.min(...updated) : null;
  const fetching = results.some((r) => r.isFetching);
  const loadingFirst = servers.isLoading || (!matrix.rows.length && results.some((r) => r.isLoading));
  const complete = !servers.isError && !affected.length;
  let emptyMessage = showUnmanaged ? 'No services found.' : 'No managed services found.';
  if (needle || onlyDiff) emptyMessage = 'No services match.';
  if (!complete) emptyMessage = 'No matching services in the available data.';

  return (
    <>
      <PageHeader title="Overview">
        <Input
          ref={filterRef}
          type="search"
          aria-label="Filter services"
          placeholder="Filter services…  /"
          className="h-8 w-52"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <Toggle id="only-diff" label="Only differences" checked={onlyDiff} onChange={setOnlyDiff} />
        <Toggle id="show-unmanaged" label="Show unmanaged" checked={showUnmanaged} onChange={setShowUnmanaged} />
        <RefreshButton oldest={oldest} fetching={fetching} />
      </PageHeader>
      <div className="p-6">
        {servers.isError && (
          <div role="alert" className="mb-3 flex items-center gap-3">
            Server list is out of date.
            <Button size="sm" variant="outline" disabled={servers.isFetching} onClick={() => servers.refetch()}>Retry</Button>
          </div>
        )}
        {affected.length > 0 && <CoverageWarning affected={affected} />}
        <div className="overflow-x-auto rounded-xl border bg-card">
          {loadingFirst ? (
            <div className="space-y-2 p-4">
              {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-7 w-full" />)}
            </div>
          ) : rows.length === 0 ? (
            <p className="p-6 text-center text-muted-foreground">{emptyMessage}</p>
          ) : (
            <OverviewMatrix envs={matrix.envs} rows={rows} onOpen={openDrawer} />
          )}
        </div>
      </div>
    </>
  );
}
