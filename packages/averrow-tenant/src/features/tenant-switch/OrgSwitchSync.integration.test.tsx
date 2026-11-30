// Real listener + real switchOrg together (only the network and location are
// faked): the sending tab must navigate, not reload; another tab must reload.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { OrgSwitchSync } from './OrgSwitchSync';
import { userWith } from './testFixtures';
import { switchOrg, pageNav, resetNavigatingForTests, SESSION_STORAGE_KEY, TAB_ID } from '@/lib/tenantSwitch';
import { setToken } from '@/lib/api';

vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: userWith(), loading: false }) }));

// Like the browser: a message reaches every OTHER channel object of that name,
// including ones in the sender's own page.
class BusChannel {
  static all = new Set<BusChannel>();
  onmessage: ((e: MessageEvent) => void) | null = null;
  constructor(public name: string) { BusChannel.all.add(this); }
  postMessage(data: unknown) {
    for (const c of BusChannel.all) if (c !== this && c.name === this.name) queueMicrotask(() => c.onmessage?.({ data } as MessageEvent));
  }
  close() { BusChannel.all.delete(this); }
}

const okSwitch = () =>
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ success: true, data: { access_token: 't', expires_in: 900, me: {} } }), { status: 200 }),
  );
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('tenant switch: sender vs other tab', () => {
  let reload: ReturnType<typeof vi.spyOn>;
  let assign: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    BusChannel.all.clear();
    resetNavigatingForTests();
    setToken(null);
    reload = vi.spyOn(pageNav, 'reload').mockImplementation(() => {});
    assign = vi.spyOn(pageNav, 'assign').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('BroadcastChannel: the sending tab assigns and does not reload; another tab reloads', async () => {
    vi.stubGlobal('BroadcastChannel', BusChannel);
    okSwitch();
    render(<OrgSwitchSync />);

    await switchOrg(6, undefined, '/alerts/12');
    await flush();
    expect(assign).toHaveBeenCalledWith('/tenant/alerts/12');
    expect(reload).not.toHaveBeenCalled();

    // Another tab (different id) announces its own switch.
    resetNavigatingForTests();
    new BusChannel('averrow-tenant-session').postMessage({ type: 'org-switched', org_id: 7, from: 'other-tab' });
    await flush();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('stays quiet for a tab that is already navigating, whoever announced', async () => {
    vi.stubGlobal('BroadcastChannel', BusChannel);
    okSwitch();
    render(<OrgSwitchSync />);
    await switchOrg(6);
    new BusChannel('averrow-tenant-session').postMessage({ type: 'org-switched', org_id: 7, from: 'other-tab' });
    await flush();
    expect(reload).not.toHaveBeenCalled();
  });

  it('storage-event fallback: the sender does not reload; another tab does', async () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    okSwitch();
    render(<OrgSwitchSync />);

    await switchOrg(6);
    expect(assign).toHaveBeenCalledWith('/tenant/');
    // The sender's own write must not reload it, even if a storage event were delivered.
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_STORAGE_KEY, newValue: JSON.stringify({ type: 'org-switched', org_id: 6, from: TAB_ID }) }));
    expect(reload).not.toHaveBeenCalled();

    resetNavigatingForTests();
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_STORAGE_KEY, newValue: JSON.stringify({ type: 'org-switched', org_id: 7, from: 'other-tab' }) }));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
