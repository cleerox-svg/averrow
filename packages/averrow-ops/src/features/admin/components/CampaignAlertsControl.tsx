import { Card, Badge } from '@/design-system/components';
import { Switch } from '@averrow/shared/ui';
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
  plan: 'On via plan',
  override: 'On via override',
  none: 'Off',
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
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span id={labelId} className="text-sm text-[color:var(--text-primary)]">
              Alert on campaigns targeting this organization&rsquo;s brands
            </span>
            <Badge status={enabled ? 'active' : 'inactive'} font="sans" label={STATE_LABEL[reason]} />
          </div>
          <p id={helpId} className="text-type-small text-[color:var(--text-tertiary)] mt-1">
            {viaPlan
              ? 'On via plan: included with the Enterprise plan, no override needed.'
              : canEdit
                ? (reason === 'override'
                  ? 'On via override: enabled by a super admin on a plan that does not include it. Switch off to follow the plan.'
                  : 'Off: an Enterprise feature. Switch on to enable it on this plan.')
                : 'An Enterprise feature. Only a super admin can switch it on for another plan.'}
          </p>
        </div>
        <Switch
          checked={enabled}
          disabled={!interactive}
          aria-busy={updateOrg.isPending}
          onCheckedChange={handleToggle}
          aria-labelledby={labelId}
          aria-describedby={helpId}
        />
      </div>
    </Card>
  );
}
