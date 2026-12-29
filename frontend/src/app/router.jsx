import { lazy } from 'react';
import { Link } from 'react-router';
import AppLayout from '@/app/AppLayout';
import OverviewPage from '@/features/overview/OverviewPage';
import EnvPage from '@/features/env/EnvPage';
import SettingsPage from '@/features/settings/SettingsPage';

// Keep the overview and environment views eager, defer secondary workflows.
const loadBuilds = () => import('@/features/builds/BuildsPage');
const BuildsPage = lazy(loadBuilds);
const BuildsIndex = lazy(async () => ({ default: (await loadBuilds()).BuildsIndex }));
const MigrationsPage = lazy(() => import('@/features/migrations/MigrationsPage'));
const HistoryPage = lazy(() => import('@/features/history/HistoryPage'));

function NotFound() {
  return (
    <div className="p-10 text-center">
      <p className="mb-2 text-[15px] font-semibold">Page not found</p>
      <Link className="text-primary underline" to="/">Back to Overview</Link>
    </div>
  );
}

export const routes = [
  {
    element: <AppLayout />,
    children: [
      { index: true, element: <OverviewPage /> },
      { path: 'env/:env', element: <EnvPage /> },
      { path: 'env/:env/:container', element: <EnvPage /> },
      { path: 'builds', element: <BuildsIndex /> },
      { path: 'builds/:project', element: <BuildsPage /> },
      { path: 'builds/:project/:num', element: <BuildsPage /> },
      { path: 'migrations', element: <MigrationsPage /> },
      { path: 'migrations/:runId', element: <MigrationsPage /> },
      { path: 'history', element: <HistoryPage /> },
      { path: 'settings', element: <SettingsPage /> },
      { path: 'settings/:section', element: <SettingsPage /> },
      { path: '*', element: <NotFound /> },
    ],
  },
];
