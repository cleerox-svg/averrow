/**
 * Which handler the Worker's `email()` entrypoint (src/index.ts) routes an
 * inbound recipient to. The single definition: `email()` dispatches on it,
 * and the `cf_email_routing` feed (feeds/cf_email_routing.ts) uses it to keep
 * only spam-trap recipients — mail Email Routing rejected for the DMARC rua
 * address or an abuse mailbox is customer / abuse-report mail, never trap
 * traffic, and is not stored.
 *
 *   dmarc_rua      DMARC aggregate-report addresses (lib/dmarc-rua.ts)
 *   abuse_mailbox  tenant aliases `verify-` / `verify_` / `report-` / `abuse-`
 *                  local parts, and the Averrow self-mailboxes
 *                  (ABUSE_MAILBOX_PLATFORM_ALIASES) on any routed domain
 *   spam_trap      everything else
 */

import { isDmarcRuaRecipient } from "./dmarc-rua";

export type InboundMailRoute = "dmarc_rua" | "abuse_mailbox" | "spam_trap";

/** Averrow self-mailboxes (PR-AA, `_averrow_platform` org, migration 0180). */
export const ABUSE_MAILBOX_PLATFORM_ALIASES: ReadonlySet<string> = new Set(["abuse", "phishing", "report", "security"]);

/** Tenant alias local-part prefixes resolved via org_abuse_aliases. */
export const ABUSE_MAILBOX_ALIAS_PREFIXES: readonly string[] = ["verify-", "verify_", "report-", "abuse-"];

/** True when the recipient's local part routes to the Abuse Mailbox handler. */
export function isAbuseMailboxRecipient(to: string): boolean {
  const localPart = (to.split("@")[0] ?? "").toLowerCase();
  return ABUSE_MAILBOX_ALIAS_PREFIXES.some((p) => localPart.startsWith(p)) || ABUSE_MAILBOX_PLATFORM_ALIASES.has(localPart);
}

export function inboundMailRoute(to: string): InboundMailRoute {
  if (isDmarcRuaRecipient(to)) return "dmarc_rua";
  if (isAbuseMailboxRecipient(to)) return "abuse_mailbox";
  return "spam_trap";
}
