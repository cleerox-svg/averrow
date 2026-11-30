// Tenant Notifications API client.
//
// User-scoped (not org-scoped). Hits /api/notifications which is the
// canonical notifications inbox already powering averrow-ops's bell.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPost } from './api';
import { useAuth } from './auth';

export interface Notification {
  id:                  string;
  user_id:             string;
  /** Tenant the notification belongs to; null/absent for account-level ones. */
  org_id?:             number | null;
  type:                string;
  severity:            string;
  title:               string;
  message:             string;
  link:                string | null;
  recommended_action:  string | null;
  state:               'unread' | 'read' | 'snoozed' | 'done';
  group_key:           string | null;
  snoozed_until:       string | null;
  created_at:          string;
}

/** notifications.org_id is TEXT in the DB, so the API returns "6", not 6. */
export function normalizeOrgId(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export interface NotificationsResponse {
  notifications: Notification[];
  unread_count:  number;
}

export function useTenantNotifications(opts: { enabled?: boolean } = {}) {
  const { user } = useAuth();

  return useQuery<NotificationsResponse>({
    queryKey: ['tenant-notifications', user?.id],
    queryFn: async () => {
      // Handler returns { success, data: Notification[], unread_count, next_cursor }
      // — unread_count + next_cursor live at the response root, NOT inside
      // data. Mirror averrow-ops's hook (src/hooks/useNotifications.ts)
      // which does the same shape pivot.
      const res = await apiGet<Notification[]>(`/api/notifications`) as unknown as {
        data:         Notification[];
        unread_count: number;
      };
      return {
        notifications: (res.data ?? []).map((n) => ({ ...n, org_id: normalizeOrgId(n.org_id) })),
        unread_count:  res.unread_count ?? 0,
      };
    },
    enabled: !!user && (opts.enabled ?? true),
    staleTime: 30_000,
  });
}

// The bell's badge. Same user-scoped endpoint ops polls; the count spans every
// tenant the user belongs to (notifications are per user, not per org).
export function useTenantUnreadCount() {
  const { user } = useAuth();
  return useQuery<number>({
    queryKey: ['tenant-notifications-unread', user?.id],
    queryFn: async () => {
      const res = await apiGet<unknown>('/api/notifications/unread-count') as unknown as { count?: number };
      return res.count ?? 0;
    },
    enabled: !!user,
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
}

function useInvalidateNotifications() {
  const qc = useQueryClient();
  return () => Promise.all([
    qc.invalidateQueries({ queryKey: ['tenant-notifications'] }),
    qc.invalidateQueries({ queryKey: ['tenant-notifications-unread'] }),
  ]);
}

export function useTenantMarkRead() {
  const invalidate = useInvalidateNotifications();
  return useMutation({
    mutationFn: async (id: string) => { await apiPost(`/api/notifications/${id}/read`, {}); },
    onSuccess: invalidate,
  });
}

export function useTenantMarkAllRead() {
  const invalidate = useInvalidateNotifications();
  return useMutation({
    mutationFn: async () => { await apiPost('/api/notifications/read-all', {}); },
    onSuccess: invalidate,
  });
}
