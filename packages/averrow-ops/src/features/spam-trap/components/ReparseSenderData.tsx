import { useState } from 'react';
import { ConfirmDialog } from '@averrow/shared/ui';
import { Button } from '@/design-system/components';
import { useAuth } from '@/lib/auth';
import { useReparseSpamTrapSenders } from '@/hooks/useSpamTrap';
import type { ReparseProgress } from '@/hooks/useSpamTrap';

/**
 * Super-admin action: re-derives sender IP / HELO and location for every stored
 * capture. Super-admin only, matching the Spam Trap page gate (the worker also admits admin).
 */
export function ReparseSenderData() {
  const { user } = useAuth();
  const reparse = useReparseSpamTrapSenders();
  const [open, setOpen] = useState(false);
  const [progress, setProgress] = useState<ReparseProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [finished, setFinished] = useState(false);

  if (user?.role !== 'super_admin') return null;

  const run = async () => {
    setError(null);
    setFinished(false);
    setProgress({ pages: 0, scanned: 0, updated: 0 });
    try {
      const total = await reparse.mutateAsync((p) => setProgress(p));
      setProgress(total);
      setFinished(true);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Re-parse failed');
    }
  };

  const pending = reparse.isPending;
  const statusText = pending || finished || error
    ? progress
      ? finished
        ? `Done: ${progress.scanned} ${progress.scanned === 1 ? 'capture' : 'captures'} checked, ${progress.updated} updated`
        : pending
          ? `Running: ${progress.scanned} checked · ${progress.updated} updated so far`
          : `Stopped after ${progress.pages} ${progress.pages === 1 ? 'page' : 'pages'}. Earlier pages were saved — run again to continue.`
      : ''
    : '';

  return (
    <div className="flex flex-col items-start gap-1 sm:items-end">
      {/* aria-disabled (not disabled) keeps focus on the trigger while a run is pending. */}
      <Button
        type="button"
        variant="secondary"
        size="sm"
        aria-disabled={pending}
        onClick={() => { if (!pending) setOpen(true); }}
        className="whitespace-nowrap"
        style={{ cursor: pending ? 'not-allowed' : 'pointer', opacity: pending ? 0.6 : 1 }}
      >
        {pending ? 'Re-parsing…' : 'Re-parse sender data'}
      </Button>
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="text-xs font-mono text-[var(--text-secondary)] empty:hidden sm:text-right"
      >
        {statusText}
      </div>
      {error && (
        <div role="alert" className="text-xs font-mono text-[var(--sev-critical-text)] sm:text-right">{error}</div>
      )}
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Re-derive sender details for all captures?"
        description="Re-reads the stored headers of every spam trap capture and rewrites its sender IP, HELO hostname, location (country, city, ASN) and SPF/DKIM/DMARC results where they differ. It can take a few minutes — keep this tab open until it finishes."
        consequence="Re-running is safe. Captures whose sender IP changes are geolocated again, and each run is written to the audit log."
        confirmLabel="Re-parse sender data"
        tone="primary"
        onConfirm={() => { void run(); }}
      />
    </div>
  );
}
