// v4 "Coverage" workspace — consolidates the detection-surface pages (Apps,
// Dark Web, Trademarks, Trends) under one nav entry as deep-linkable tabs.
// The old standalone paths (/apps, /dark-web, /trademarks, /trends) redirect
// here (LEGACY_TAB_PATHS).

import { lazy } from 'react';
import { TabbedWorkspace, type WorkspaceTab } from '@/components/v4/TabbedWorkspace';

const Apps = lazy(() => import('@/features/apps/Apps').then(m => ({ default: m.Apps })));
const OfficialApps = lazy(() => import('@/features/apps/OfficialAppsReview').then(m => ({ default: m.OfficialAppsReview })));
const DarkWeb = lazy(() => import('@/features/dark-web/DarkWeb').then(m => ({ default: m.DarkWeb })));
const Trademarks = lazy(() => import('@/features/trademarks/Trademarks').then(m => ({ default: m.Trademarks })));
const Trends = lazy(() => import('@/features/trends/Trends').then(m => ({ default: m.Trends })));

const BotTraffic = lazy(() => import('@/features/bot-traffic/BotTraffic').then(m => ({ default: m.BotTraffic })));

const TABS: WorkspaceTab[] = [
  { id: 'apps', label: 'Apps', Component: Apps,
    def: 'App-store impersonation coverage — fake mobile listings mimicking your brand by bundle ID, name, or developer.' },
  { id: 'official-apps', label: 'Official apps', Component: OfficialApps,
    def: 'App-store apps the auto-fill could not confirm as official — approve to add them (and their developer) to the brand, or reject.' },
  { id: 'dark-web', label: 'Dark web', Component: DarkWeb,
    def: 'Paste archives and leak forums monitored for brand mentions — confirmed leaks and ransomware listings.' },
  { id: 'trademarks', label: 'Trademarks', Component: Trademarks,
    def: 'Wordmark misuse unified across social, app-store, and domain signals — where your marks are being abused.' },
  { id: 'trends', label: 'Trends', Component: Trends,
    def: 'Threat trends over time — what is rising, falling, and shifting across the detection surfaces.' },
  { id: 'bot-traffic', label: 'Bot traffic', Component: BotTraffic,
    def: 'Share of internet HTTP traffic classified as automated, with top origin countries, networks, and verified-bot categories.' },
];

export function CoverageWorkspace() {
  return <TabbedWorkspace crumb="Intelligence" title="Coverage" tabs={TABS} />;
}
