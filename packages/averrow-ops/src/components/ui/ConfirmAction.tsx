import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@averrow/shared/ui';

/** One-click-safe action control shared by Feeds and Agents.
 *
 *  Idle: a ghost button. Click -> the caller flips `confirming` -> a labelled
 *  group ("<question>" + Confirm / Cancel). Confirm takes focus when the group
 *  opens, Escape cancels, and focus goes back to the idle button when the
 *  group closes. The component is controlled: the caller owns `confirming`
 *  and the request itself, so it works with a hook state machine (feeds) or
 *  react-query mutations (agents). Buttons are the shared-kit Button, which
 *  has the 44px coarse-pointer height. */
export function ConfirmAction({
  label, icon, color, question, groupLabel, confirmLabel,
  confirming, pending = false, pendingLabel, disabled = false,
  onStart, onConfirm, onCancel, idleRef, idleProps,
}: {
  label:         string;
  icon?:         ReactNode;
  color:         string;
  /** Names the action, e.g. "Run now?", "Reset circuit?" */
  question:      string;
  /** aria-label of the confirm group */
  groupLabel:    string;
  /** aria-label of the Confirm button */
  confirmLabel:  string;
  confirming:    boolean;
  /** This action's request is in flight: spinner + `pendingLabel`. */
  pending?:      boolean;
  pendingLabel?: string;
  /** Another action in the same group is open or running: this one is inert. */
  disabled?:     boolean;
  onStart:       () => void;
  onConfirm:     () => void;
  onCancel:      () => void;
  /** Lets a caller move focus to the idle button for its own transitions. */
  idleRef?:      RefObject<HTMLButtonElement>;
  idleProps?:    Record<string, string>;
}) {
  const ownIdle = useRef<HTMLButtonElement>(null);
  const idle = idleRef ?? ownIdle;
  const confirmRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(confirming);

  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
    else if (wasConfirming.current) idle.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming, idle]);

  if (confirming) {
    return (
      <div
        role="group"
        aria-label={groupLabel}
        className="flex items-center gap-1 flex-wrap"
        onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onCancel(); } }}
      >
        <span className="font-mono text-[11px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
          {question}
        </span>
        <Button ref={confirmRef} type="button" variant="primary" size="sm" aria-label={confirmLabel} onClick={onConfirm}>
          Confirm
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    );
  }
  return (
    <Button
      ref={idle}
      type="button"
      variant="ghost"
      size="sm"
      aria-busy={pending}
      disabled={disabled}
      onClick={() => { if (!pending) onStart(); }}
      style={{ color }}
      {...idleProps}
    >
      {pending ? <Loader2 size={12} className="animate-spin" /> : icon}
      {pending && pendingLabel ? pendingLabel : label}
    </Button>
  );
}
