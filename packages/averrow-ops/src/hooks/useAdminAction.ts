import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';

export type AdminActionState = 'idle' | 'confirming' | 'loading' | 'success' | 'error';

/** How a caller reads the response body: a request can be HTTP-ok while the
 *  work it started did not succeed (e.g. a feed pull that reported errors). */
export interface AdminActionOutcome {
  ok: boolean;
  /** Short result text shown next to the success / error indicator. */
  message?: string;
}

export interface AdminActionOptions<T> {
  onSuccess?: (data: T | undefined, message: string) => void;
  /** Runs after every attempt, success or failure (e.g. refetch state the server may have changed even when the call failed). */
  onSettled?: () => void;
  interpret?: (data: T | undefined) => AdminActionOutcome;
  /** Success indicator lifetime in ms. Errors are never auto-cleared: they
   *  stay until dismissed or the next attempt (touch devices have no hover). */
  successMs?: number;
}

export function useAdminAction<T = unknown>(
  endpoint: string,
  onSuccessOrOptions?: (() => void) | AdminActionOptions<T>,
) {
  const opts: AdminActionOptions<T> =
    typeof onSuccessOrOptions === 'function'
      ? { onSuccess: () => onSuccessOrOptions() }
      : onSuccessOrOptions ?? {};
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const [state, setState] = useState<AdminActionState>('idle');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => clearTimer, [clearTimer]);

  const execute = useCallback(async () => {
    clearTimer();
    setError('');
    setMessage('');
    setState('loading');
    try {
      const res = await api.post<T>(endpoint);
      if (res.error || res.success === false) {
        throw new Error(res.error || 'Request failed');
      }
      const outcome = optsRef.current.interpret?.(res.data) ?? { ok: true };
      if (!outcome.ok) throw new Error(outcome.message || 'Action did not complete');
      setMessage(outcome.message ?? '');
      setState('success');
      optsRef.current.onSuccess?.(res.data, outcome.message ?? '');
      timer.current = setTimeout(() => setState('idle'), optsRef.current.successMs ?? 4000);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setState('error');
    } finally {
      optsRef.current.onSettled?.();
    }
  }, [endpoint, clearTimer]);

  // Stable identities: callers (e.g. Feeds) hand these to effects and to a parent.
  const confirm = useCallback(() => { clearTimer(); setState('confirming'); }, [clearTimer]);
  const cancel = useCallback(() => { clearTimer(); setState('idle'); }, [clearTimer]);
  const dismiss = useCallback(() => { clearTimer(); setError(''); setState('idle'); }, [clearTimer]);

  return {
    state,
    error,
    message,
    confirm,
    cancel,
    dismiss,
    execute,
  };
}
