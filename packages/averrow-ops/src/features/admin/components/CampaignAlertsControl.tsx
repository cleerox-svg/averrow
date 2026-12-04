import { Card, Badge } from '@/design-system/components';
import { SectionLabel } from '@/components/ui/SectionLabel';
import { useToast } from '@/components/ui/Toast';
import { useAdminUpdateOrg } from '@/hooks/useAdminOrgs';
import type { AdminOrg } from '@/hooks/useAdminOrgs';

type Reason = 'plan' | 'override' | 'none';

/** Resolve the display state, tolerating a backend that has not shipped the fields yet. */
export function resolveCampaignAlerts(org: AdminOrg): { enabled: boolean; reason: Reason } {
  const isEnterprise = org.plan === 'enterprise';
  const reason: Reason =
    org.campaign_alerts_reason ??
    (isEnterprise ? 'plan' : org.campaign_alerts_override === 1 ? 'override' : 'none');
  const enabled = org.campaign_alerts_enabled ?? reason !== 'none';
  return { enabled, reason };
}

const STATE_LABEL: Record<Reason, string> = {
  plan: 'On — included in Enterprise plan',
  override: 'On — enabled by override',
  none: 'Off — Enterprise feature',
};

export function CampaignAlertsControl({ orgId, org, canEdit }: { orgId: string; org: AdminOrg; canEdit: boolean }) {
  const updateOrg = useAdminUpdateOrg();
  const { showToast } = useToast();
  const { enabled, reason } = resolveCampaignAlerts(org);
  const viaPlan = reason === 'plan';
  const interactive = canEdit && !viaPlan;
  const labelId = `campaign-alerts-label-${orgId}`;
  const helpId = `campaign-alerts-help-${orgId}`;

  const handleToggle = async () => {
    if (!interactive || updateOrg.isPending) return;
    const turnOn = !enabled;
    try {
      const { res } = await updateOrg.mutateAsync({ orgId, campaign_alerts_override: turnOn ? true : null });
      if (!res.success) throw new Error(res.error ?? 'Could not update campaign alerts');
      showToast(turnOn ? `Campaign alerts enabled for ${org.name}` : `Campaign alerts follow the plan for ${org.name}`, 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not update campaign alerts', 'error');
    }
  };

  return (
    <Card>
      <SectionLabel className="mb-3">Campaign alerts</SectionLabel>
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span id={labelId} className="text-sm text-[color:var(--text-primary)]">Campaign alerts</span>
            <Badge variant={enabled ? 'success' : 'default'}>{STATE_LABEL[reason]}</Badge>
          </div>
          <p id={helpId} className="text-type-small text-[color:var(--text-tertiary)] mt-1">
            {viaPlan
              ? 'Included with the Enterprise plan; no override needed.'
              : canEdit
                ? 'Alerts when a campaign targets this organization’s brands. An Enterprise feature; switch on to enable it on this plan.'
                : 'An Enterprise feature. Only a super admin can switch it on for another plan.'}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-labelledby={labelId}
          aria-describedby={helpId}
          disabled={!interactive || updateOrg.isPending}
          onClick={handleToggle}
          className="relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border border-[color:var(--border-base)] transition-colors disabled:opacity-60 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)]"
          style={{ background: enabled ? 'var(--primary)' : 'var(--bg-card)' }}
        >
          <span
            aria-hidden="true"
            className="inline-block h-4 w-4 rounded-full transition-transform"
            style={{
              background: enabled ? 'var(--primary-ink)' : 'var(--text-muted)',
              transform: enabled ? 'translateX(24px)' : 'translateX(4px)',
            }}
          />
        </button>
      </div>
    </Card>
  );
}
