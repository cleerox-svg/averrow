import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { OrgSwitchSync } from './OrgSwitchSync';
import { userWith } from './testFixtures';
import { pageNav, SESSION_STORAGE_KEY } from '@/lib/tenantSwitch';

let mockState: { user: ReturnType<typeof userWith> | null; loading: boolean } = { user: userWith(), loading: false };
vi.mock('@/lib/auth', () => ({ useAuth: () => mockState }));

class FakeChannel {
  static last: FakeChannel | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  constructor() { FakeChannel.last = this; }
  postMessage() {}
  close() {}
}

describe('OrgSwitchSync (other-tab listener)', () => {
  let reload: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    mockState = { user: userWith(), loading: false };
    FakeChannel.last = null;
    vi.stubGlobal('BroadcastChannel', FakeChannel);
    reload = vi.spyOn(pageNav, 'reload').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('reloads when another tab switched to a different org', () => {
    render(<OrgSwitchSync />);
    FakeChannel.last!.onmessage?.({ data: { type: 'org-switched', org_id: 6 } } as MessageEvent);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the switch is to this tab\'s own org', () => {
    render(<OrgSwitchSync />);
    FakeChannel.last!.onmessage?.({ data: { type: 'org-switched', org_id: 5 } } as MessageEvent);
    expect(reload).not.toHaveBeenCalled();
  });

  it('also reloads a tab with no org chosen (the picker)', () => {
    mockState = { user: userWith({ organization: null, org_selection_required: true }), loading: false };
    render(<OrgSwitchSync />);
    FakeChannel.last!.onmessage?.({ data: { type: 'org-switched', org_id: 6 } } as MessageEvent);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('works through the storage-event fallback', () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    render(<OrgSwitchSync />);
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_STORAGE_KEY, newValue: JSON.stringify({ type: 'org-switched', org_id: 7 }) }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not listen while signed out', () => {
    mockState = { user: null, loading: false };
    render(<OrgSwitchSync />);
    expect(FakeChannel.last).toBeNull();
  });
});
