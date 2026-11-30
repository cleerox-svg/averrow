import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { switchOrg, listenForOrgSwitch, TAB_ID, resetNavigatingForTests, safeTenantPath, pageNav, USER_CACHE_KEY, SESSION_CHANNEL, SESSION_STORAGE_KEY } from './tenantSwitch';
import { getToken, setToken, registerAuthLost } from './api';
import { queryClient } from './queryClient';

function mockFetchJson(status: number, body: unknown) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body), { status }));
}

class FakeChannel {
  static instances: FakeChannel[] = [];
  static posted: unknown[] = [];
  onmessage: ((e: MessageEvent) => void) | null = null;
  closed = false;
  constructor(public name: string) { FakeChannel.instances.push(this); }
  postMessage(m: unknown) { FakeChannel.posted.push({ name: this.name, m }); }
  close() { this.closed = true; }
}

describe('switchOrg', () => {
  let assign: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetNavigatingForTests();
    FakeChannel.instances = []; FakeChannel.posted = [];
    vi.stubGlobal('BroadcastChannel', FakeChannel);
    assign = vi.spyOn(pageNav, 'assign').mockImplementation(() => {});
    setToken('old-token');
    localStorage.setItem(USER_CACHE_KEY, '{"id":"u1"}');
    queryClient.setQueryData(['alerts', 5], [{ id: 1 }]);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); setToken(null); });

  it('posts the switch, swaps the token, clears cache + cached user, broadcasts, then reloads /tenant/', async () => {
    const fetchSpy = mockFetchJson(200, { success: true, data: { access_token: 'new-token', expires_in: 900, me: {} } });
    await switchOrg(6, true);

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/auth/switch-org');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ org_id: 6, remember: true });
    expect(getToken()).toBe('new-token');
    expect(queryClient.getQueryData(['alerts', 5])).toBeUndefined();
    expect(localStorage.getItem(USER_CACHE_KEY)).toBeNull();
    expect(FakeChannel.posted).toEqual([{ name: SESSION_CHANNEL, m: { type: 'org-switched', org_id: 6, from: TAB_ID } }]);
    expect(assign).toHaveBeenCalledWith('/tenant/');
  });

  it('omits remember when not given and lands on a validated redirect path', async () => {
    const fetchSpy = mockFetchJson(200, { success: true, data: { access_token: 't', expires_in: 900, me: {} } });
    await switchOrg(6, undefined, '/alerts/9?x=1');
    expect(JSON.parse((fetchSpy.mock.calls[0]![1] as RequestInit).body as string)).toEqual({ org_id: 6 });
    expect(assign).toHaveBeenCalledWith('/tenant/alerts/9?x=1');
  });

  it('never redirects to an unsafe link', async () => {
    mockFetchJson(200, { success: true, data: { access_token: 't', expires_in: 900, me: {} } });
    await switchOrg(6, undefined, '//evil.example/x');
    expect(assign).toHaveBeenCalledWith('/tenant/');
  });

  it('falls back to a storage event when BroadcastChannel is unavailable', async () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    mockFetchJson(200, { success: true, data: { access_token: 't', expires_in: 900, me: {} } });
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    await switchOrg(7);
    const call = setItem.mock.calls.find(([k]) => k === SESSION_STORAGE_KEY);
    expect(JSON.parse(call![1])).toMatchObject({ type: 'org-switched', org_id: 7 });
  });

  it('maps 404 to the no-longer-a-member message and changes nothing', async () => {
    mockFetchJson(404, { success: false, error: 'Not a member' });
    await expect(switchOrg(6)).rejects.toThrow("You're no longer a member of that tenant.");
    expect(getToken()).toBe('old-token');
    expect(queryClient.getQueryData(['alerts', 5])).toBeDefined();
    expect(localStorage.getItem(USER_CACHE_KEY)).not.toBeNull();
    expect(assign).not.toHaveBeenCalled();
    expect(FakeChannel.posted).toEqual([]);
  });

  it('maps 403 to the staff message', async () => {
    mockFetchJson(403, { success: false, error: 'Forbidden' });
    await expect(switchOrg(6)).rejects.toThrow("Staff accounts can't switch tenants.");
  });
});

describe('switchOrg auth + rate-limit failures', () => {
  let assign: ReturnType<typeof vi.spyOn>;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const OK = { success: true, data: { access_token: 'fresh', expires_in: 900, me: {} } };
  beforeEach(() => {
    resetNavigatingForTests();
    vi.stubGlobal('BroadcastChannel', FakeChannel);
    assign = vi.spyOn(pageNav, 'assign').mockImplementation(() => {});
    setToken('almost-expired');
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); registerAuthLost(() => {}); setToken(null); });

  it('401 -> one cookie refresh -> retry succeeds with the new token', async () => {
    const lost = vi.fn();
    registerAuthLost(lost);
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(401, { success: false, error: 'Access token about to expire; refresh first' }))
      .mockResolvedValueOnce(json(200, { success: true, data: { token: 'refreshed' } }))
      .mockResolvedValueOnce(json(200, OK));
    await switchOrg(6);
    const urls = fetchSpy.mock.calls.map((c) => c[0]);
    expect(urls).toEqual(['/api/auth/switch-org', '/api/auth/refresh', '/api/auth/switch-org']);
    const retryAuth = (fetchSpy.mock.calls[2]![1] as RequestInit).headers as Record<string, string>;
    expect(retryAuth.Authorization).toBe('Bearer refreshed');
    expect(getToken()).toBe('fresh');
    expect(assign).toHaveBeenCalledWith('/tenant/');
    expect(lost).not.toHaveBeenCalled();
  });

  it('401 again after the retry -> signs out through the auth flow, no navigation', async () => {
    const lost = vi.fn();
    registerAuthLost(lost);
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(401, { success: false, error: 'Session invalidated' }))
      .mockResolvedValueOnce(json(200, { success: true, data: { token: 'refreshed' } }))
      .mockResolvedValueOnce(json(401, { success: false, error: 'Session invalidated' }));
    await expect(switchOrg(6)).rejects.toThrow('Your session has ended. Sign in again.');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
  });

  it('401 with a REFUSED refresh (401) also signs out', async () => {
    const lost = vi.fn();
    registerAuthLost(lost);
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(401, { success: false, error: 'Session expired. Please log in again.' }))
      .mockResolvedValueOnce(json(401, { success: false, error: 'no' }));
    await expect(switchOrg(6)).rejects.toThrow('Your session has ended');
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it('refresh 500 (transient) -> friendly error, stays signed in', async () => {
    const lost = vi.fn();
    registerAuthLost(lost);
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(401, { success: false, error: 'Access token about to expire; refresh first' }))
      .mockResolvedValueOnce(json(500, { success: false, error: 'D1 DB is overloaded' }));
    await expect(switchOrg(6)).rejects.toThrow("Couldn't switch tenants right now — check your connection and try again.");
    expect(lost).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  it('refresh network error (transient) -> stays signed in', async () => {
    const lost = vi.fn();
    registerAuthLost(lost);
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(401, { success: false, error: 'refresh first' }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(switchOrg(6)).rejects.toThrow("Couldn't switch tenants right now");
    expect(lost).not.toHaveBeenCalled();
  });

  it('429 shows the rate-limit copy, without signing out', async () => {
    const lost = vi.fn();
    registerAuthLost(lost);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(429, { success: false, error: 'Too many requests' }));
    await expect(switchOrg(6)).rejects.toThrow('Too many tenant switches — wait a minute and try again.');
    expect(lost).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('listenForOrgSwitch', () => {
  beforeEach(() => resetNavigatingForTests());
  afterEach(() => { vi.unstubAllGlobals(); });

  it('reports valid BroadcastChannel messages and ignores junk', () => {
    FakeChannel.instances = [];
    vi.stubGlobal('BroadcastChannel', FakeChannel);
    const cb = vi.fn();
    const stop = listenForOrgSwitch(cb);
    const ch = FakeChannel.instances[0]!;
    ch.onmessage?.({ data: { type: 'org-switched', org_id: 9 } } as MessageEvent);
    ch.onmessage?.({ data: { type: 'other', org_id: 9 } } as MessageEvent);
    ch.onmessage?.({ data: { type: 'org-switched', org_id: '9' } } as MessageEvent);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(9);
    stop();
    expect(ch.closed).toBe(true);
  });

  it('reports storage-event fallback messages', () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const cb = vi.fn();
    const stop = listenForOrgSwitch(cb);
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_STORAGE_KEY, newValue: JSON.stringify({ type: 'org-switched', org_id: 4 }) }));
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_STORAGE_KEY, newValue: 'not json' }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'other', newValue: JSON.stringify({ type: 'org-switched', org_id: 5 }) }));
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(4);
    stop();
  });
});

describe('listenForOrgSwitch self-origin', () => {
  beforeEach(() => resetNavigatingForTests());
  afterEach(() => { vi.unstubAllGlobals(); });

  it('ignores messages tagged with this tab\'s id, accepts other tabs\'', () => {
    FakeChannel.instances = [];
    vi.stubGlobal('BroadcastChannel', FakeChannel);
    const cb = vi.fn();
    const stop = listenForOrgSwitch(cb);
    const ch = FakeChannel.instances[0]!;
    ch.onmessage?.({ data: { type: 'org-switched', org_id: 9, from: TAB_ID } } as MessageEvent);
    expect(cb).not.toHaveBeenCalled();
    ch.onmessage?.({ data: { type: 'org-switched', org_id: 9, from: 'other-tab' } } as MessageEvent);
    expect(cb).toHaveBeenCalledWith(9);
    stop();
  });
});

describe('safeTenantPath', () => {
  it.each([
    ['/alerts/5', '/alerts/5'],
    ['/alerts?status=new&x=1#top', '/alerts?status=new&x=1#top'],
    ['/tenant/takedowns/3', '/takedowns/3'],
    ['/tenant', '/'],
  ])('accepts %s', (input, out) => expect(safeTenantPath(input)).toBe(out));

  it.each([
    [null], [''], ['alerts'], ['//evil.com'], ['https://evil.com'], ['/\\evil.com'], ['/a\nb'], ['javascript:alert(1)'], ['/a<b>'],
  ])('rejects %s', (input) => expect(safeTenantPath(input as string | null)).toBeNull());
});
