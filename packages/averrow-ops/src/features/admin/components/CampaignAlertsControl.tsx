import { Card, Badge } from '@/design-system/components';
import { Button } from '@/components/ui/Button';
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
  const resolved = resolveCampaignAlerts(org);
  const billingBlocked = org.campaign_alerts_billing_ok === false;
  const isEnterprise = org.plan === 'enterprise';
  // Billing-blocked: alerts are off, but the switch keeps showing the configured
  // plan / override so a super admin can pre-set it.
  const reason: Reason = billingBlocked ? 'none' : resolved.reason;
  const enabled = billingBlocked ? false : resolved.enabled;
  const switchChecked = billingBlocked ? isEnterprise || org.campaign_alerts_override === 1 : enabled;
  const viaPlan = billingBlocked ? isEnterprise : reason === 'plan';
  const interactive = canEdit && !viaPlan;
  const labelId = `campaign-alerts-label-${orgId}`;
  const helpId = `campaign-alerts-help-${orgId}`;

  const staleOverride = viaPlan && org.campaign_alerts_override === 1;

  const setOverride = async (turnOn: boolean) => {
    if (updateOrg.isPending) return;
    try {
      const { res } = await updateOrg.mutateAsync({ orgId, campaign_alerts_override: turnOn ? true : null });
      if (!res.success) throw new Error(res.error ?? 'Could not update campaign alerts');
      showToast(turnOn ? `Campaign alerts enabled for ${org.name}` : `Campaign alerts follow the plan for ${org.name}`, 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not update campaign alerts', 'error');
    }
  };

  const handleToggle = () => {
    if (!interactive) return;
    void setOverride(!switchChecked);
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
            {billingBlocked
              ? `Off \u2014 billing is ${org.billing_status ?? 'not active'}. Campaign alerts resume when billing is active.${
                  canEdit && !viaPlan ? ' The override takes effect once billing is active.' : ''}`
              : viaPlan
              ? 'On via plan: included with the Enterprise plan, no override needed.'
              : canEdit
                ? (reason === 'override'
                  ? 'On via override: enabled by a super admin on a plan that does not include it. Switch off to follow the plan.'
                  : 'Off: an Enterprise feature. Switch on to enable it on this plan.')
                : 'An Enterprise feature. Only a super admin can switch it on for another plan.'}
          </p>
        </div>
        <Switch
          checked={switchChecked}
          disabled={!interactive}
          aria-busy={updateOrg.isPending}
          onCheckedChange={handleToggle}
          aria-labelledby={labelId}
          aria-describedby={helpId}
        />
      </div>
      {staleOverride && canEdit && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <p className="text-type-small text-[color:var(--text-tertiary)]">
            An override is also set and will keep campaign alerts on if the plan changes.
          </p>
          <Button variant="secondary" size="sm" disabled={updateOrg.isPending} onClick={() => void setOverride(false)}>
            Clear override
          </Button>
        </div>
      )}
    </Card>
  );
}
