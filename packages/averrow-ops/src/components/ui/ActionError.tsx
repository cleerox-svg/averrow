import { X } from 'lucide-react';
import { Button } from '@averrow/shared/ui';

/** Inline failure for an admin action: the full message (never clamped or
 *  tooltip-only: touch has no hover) plus Retry / Dismiss, so a failure that
 *  no longer auto-clears can always be resolved from where it appears. */
export function ActionError({
  message, onRetry, onDismiss,
}: {
  message:    string;
  onRetry?:   () => void;
  onDismiss:  () => void;
}) {
  return (
    <div
      className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px]"
      style={{ color: 'var(--red-text)' }}
      onClick={(e) => e.stopPropagation()}
    >
      <X size={12} className="flex-shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">{message}</span>
      {onRetry && (
        <Button type="button" variant="ghost" size="sm" onClick={onRetry}>Retry</Button>
      )}
      <Button type="button" variant="ghost" size="sm" onClick={onDismiss}>Dismiss</Button>
    </div>
  );
}
