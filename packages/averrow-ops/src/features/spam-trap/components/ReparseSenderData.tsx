import { useState } from 'react';
import { ConfirmDialog } from '@averrow/shared/ui';
import { useAuth } from '@/lib/auth';
import { useReparseSpamTrapSenders } from '@/hooks/useSpamTrap';
import type { ReparseProgress } from '@/hooks/useSpamTrap';

/**
 * Admin-only action: re-derives sender IP / HELO and location for every stored
 * capture. Matches the worker gate (requireAdmin: admin + super_admin).
 */
export function ReparseSenderData() {
  const { user } = useAuth();
  const reparse = useReparseSpamTrapSenders();
  const [open, setOpen] = useState(false);
  const [progress, setProgress] = useState<ReparseProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [finished, setFinished] = useState(false);

  if (user?.role !== 'super_admin' && user?.role !== 'admin') return null;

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

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={() => setOpen(true)}
        disabled={reparse.isPending}
        className="px-3 py-1.5 rounded-lg bg-primary-tint border border-primary/30 text-[var(--primary-text)] text-[11px] font-mono hover:bg-primary-tint disabled:opacity-40 transition-colors"
      >
        {reparse.isPending ? 'Re-parsing…' : 'Re-parse sender data'}
      </button>
      {progress && (reparse.isPending || finished || error) && (
        <div role="status" className="text-[10px] font-mono text-[var(--text-secondary)]">
          {finished ? 'Done: ' : reparse.isPending ? 'Running: ' : 'Stopped: '}
          {progress.pages} {progress.pages === 1 ? 'page' : 'pages'} · {progress.scanned} scanned · {progress.updated} updated
        </div>
      )}
      {error && (
        <div role="alert" className="text-[10px] font-mono text-[var(--sev-critical)]">{error}</div>
      )}
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Re-parse sender data?"
        description="Re-derives the sender IP and location for all stored spam trap captures. It processes them in pages of 200 and writes an audit log entry."
        consequence="Captures whose sender changes are geolocated again. You can run it again at any time."
        confirmLabel="Re-parse sender data"
        tone="primary"
        onConfirm={() => { void run(); }}
      />
    </div>
  );
}
