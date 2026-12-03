/**
 * Spam-trap capture intelligence — the pure parts of src/spam-trap.ts plus
 * one best-effort geo lookup.
 *
 *   extractReceivedHeaders / extractSendingIp / extractHeloHostname
 *       The sending IP is the client that connected to OUR MX. Cloudflare
 *       Email Routing stamps that hop as
 *         Received: from mail.nash-yug.ru (168.113.175.63)
 *                 by cloudflare-email.net (cloudflare) id … for <…>; <date>
 *       i.e. `(ip)`, not the `[ip]` the old parser looked for, so every
 *       capture stored a wrong IP (127.0.0.1, 172.22.x, an earlier relay's
 *       public IP) or none. The parser now reads the hop whose `by` clause is
 *       Cloudflare's MX, accepts `(ip)` / `[ip]` / `[IPv6:…]`, IPv4 and IPv6,
 *       and never returns a loopback / private / reserved address.
 *
 *   deriveSpamTrapFanoutKey  (column spam_trap_captures.fanout_key)
 *       One spam run fans out across up to a dozen trap addresses. The key
 *       groups those copies: normalised subject + sender registrable domain
 *       (the Reply-To domain when From is a freemail address). This is NOT
 *       `phishing_pattern_signals.campaign_key` (the day-bucketed W1 rollup
 *       key, lib/phishing-pattern-signals.ts) — different table, different
 *       meaning, hence the different name.
 *
 *   extractActorIocs
 *       Advance-fee / 419 scams carry no URL, so nothing about the actor was
 *       kept. Keeps the Reply-To (when off the From domain), other contact
 *       addresses in the body, international phone numbers and crypto
 *       wallets. Staff-only evidence: never creates threats or alerts.
 */

import type { Env } from "../types";
import { registrableDomain } from "./registrable-domain";
import { isFreemailDomain } from "./freemail";
import { isReservedForGeo } from "./dmarc-source-rollup";
import { lookupGeoMmdb } from "./geoip-mmdb";
import { batchGeoLookup } from "./geoip";

// ─── Received headers / sending IP ──────────────────────────────────

/** `by` hosts that mark the hop our MX (Cloudflare Email Routing) added. */
const OUR_MX_BY_RE = /\bby\s+[^\s;]*(?:cloudflare-email\.net|mx\.cloudflare\.net)\b/i;

/**
 * Every `Received:` header in the raw message, top (newest) first, with
 * continuation lines unfolded. extractHeaders() in spam-trap.ts joins
 * duplicates with "; ", which is ambiguous here because each Received
 * header itself ends with "; <date>".
 */
export function extractReceivedHeaders(rawText: string): string[] {
  let headerEnd = rawText.indexOf("\r\n\r\n");
  if (headerEnd < 0) headerEnd = rawText.indexOf("\n\n");
  const section = headerEnd > 0 ? rawText.substring(0, headerEnd) : rawText.substring(0, 20000);
  const unfolded = section.replace(/\r?\n[ \t]+/g, " ");
  const out: string[] = [];
  for (const line of unfolded.split(/\r?\n/)) {
    const m = line.match(/^received:\s*(.*)$/i);
    if (m) out.push((m[1] ?? "").replace(/\s+/g, " ").trim());
  }
  return out;
}

function parseIpv4(raw: string): string | null {
  const m = raw.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1, 5).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return parts.join(".");
}

function parseIpv6(raw: string): string | null {
  const s = raw.toLowerCase().replace(/^ipv6:/, "");
  if (!/^[0-9a-f:.]+$/.test(s) || !s.includes(":")) return null;
  const doubles = s.split("::").length - 1;
  if (doubles > 1) return null;
  const groups = s.split(":");
  if (groups.length < 3 || groups.length > 8) return null;
  if (doubles === 0 && groups.length !== 8 && !s.includes(".")) return null;
  return s;
}

/**
 * True for an address that can be a real internet sender: a valid IPv4
 * outside private / loopback / CGNAT / link-local / multicast /
 * documentation / benchmarking ranges (isReservedForGeo, the DMARC
 * rollup's filter), or a global-unicast IPv6 (2000::/3) that is not the
 * 2001:db8::/32 documentation range. IPv4-mapped IPv6 is judged by its
 * IPv4 part.
 */
export function isPublicSendingIp(ip: string): boolean {
  const v4 = parseIpv4(ip);
  if (v4) return !isReservedForGeo(v4);
  const v6 = parseIpv6(ip);
  if (!v6) return false;
  const mapped = v6.match(/^(?:0{0,4}:){0,5}:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) {
    const inner = parseIpv4(mapped[1] ?? "");
    return inner !== null && !isReservedForGeo(inner);
  }
  const first = v6.startsWith(":") ? "0" : (v6.split(":")[0] ?? "0");
  const firstWord = parseInt(first || "0", 16);
  if (!Number.isFinite(firstWord)) return false;
  // Global unicast only: 2000::/3 (first 16 bits 0x2000–0x3fff).
  if (firstWord < 0x2000 || firstWord > 0x3fff) return false;
  // 2001:db8::/32 documentation.
  const second = parseInt(v6.split(":")[1] || "0", 16);
  if (firstWord === 0x2001 && second === 0x0db8) return false;
  return true;
}

/** The `from …` clause of one Received header (up to ` by `), or "". */
function fromClause(received: string): string {
  const m = received.match(/^\s*from\s+(.*?)(?:\s+by\s+|;|$)/i);
  return m?.[1] ?? "";
}

/** IP literals in a from-clause, in order: `(ip)`, `[ip]`, `[IPv6:…]`. */
function ipCandidates(clause: string): string[] {
  const out: string[] = [];
  const re = /[[(]\s*((?:ipv6:)?[0-9a-f:.]{2,})\s*[\])]/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clause)) !== null) {
    const raw = (m[1] ?? "").trim();
    const ip = parseIpv4(raw) ?? parseIpv6(raw);
    if (ip) out.push(ip);
  }
  return out;
}

/** The hop our MX added: the first Received whose `by` is Cloudflare's MX. */
function ourMxHop(received: readonly string[]): string | null {
  return received.find((r) => OUR_MX_BY_RE.test(r)) ?? null;
}

/**
 * The public IP of the client that delivered the message to our MX.
 * Reads the Cloudflare-added hop; without one (non-Cloudflare MX, a test
 * message) the first Received header whose from-clause carries a public IP.
 * Never returns a private / loopback / reserved address.
 */
export function extractSendingIp(received: readonly string[]): string | null {
  const hop = ourMxHop(received);
  const hops = hop ? [hop] : received;
  for (const h of hops) {
    const ip = ipCandidates(fromClause(h)).find(isPublicSendingIp);
    if (ip) return ip;
  }
  return null;
}

/**
 * The HELO/EHLO name the sending client gave our MX: an explicit
 * `helo=` / `ehlo=` in that hop, else the first token of its from-clause
 * (Cloudflare: `from <helo> (<ip>)`). Null when the token is an IP literal.
 */
export function extractHeloHostname(received: readonly string[]): string | null {
  const hop = ourMxHop(received) ?? received[0] ?? "";
  const explicit = hop.match(/\b(?:helo|ehlo)=([^\s)\];]+)/i);
  if (explicit?.[1]) return explicit[1].toLowerCase();
  const token = fromClause(hop).split(/\s+/)[0] ?? "";
  const cleaned = token.replace(/^[[(]|[\])]$/g, "").toLowerCase();
  if (!cleaned || parseIpv4(cleaned) || parseIpv6(cleaned)) return null;
  return /^[a-z0-9._-]+$/.test(cleaned) ? cleaned : null;
}

// ─── Campaign key ───────────────────────────────────────────────────

/** Addresses inside a header value: `Name <a@b>` → `a@b`; bare `a@b` too. */
export function parseEmailAddress(value: string | null | undefined): string | null {
  if (!value) return null;
  const angle = value.match(/<\s*([^<>\s@]+@[^<>\s@]+)\s*>/);
  const bare = angle?.[1] ?? value.match(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/)?.[1];
  return bare ? bare.toLowerCase().replace(/\.$/, "") : null;
}

function hostOf(email: string | null): string | null {
  if (!email) return null;
  const at = email.lastIndexOf("@");
  if (at <= 0) return null;
  const host = email.slice(at + 1).toLowerCase().trim().replace(/\.$/, "");
  return host || null;
}

function regDomainOf(host: string | null): string | null {
  if (!host) return null;
  return registrableDomain(host) ?? host;
}

/**
 * Subject as one campaign sees it: repeated reply/forward prefixes
 * (Re:, RE:, Fwd:, FW:, Fw:, AW:, WG:, TR:, also `Re[2]:`) stripped,
 * the trap recipient's address / local part removed (a run that greets
 * each trap by name still groups), whitespace collapsed, lowercased.
 */
export function normalizeSpamSubject(subject: string, trapAddress?: string | null): string {
  let s = (subject ?? "").toLowerCase();
  const trap = (trapAddress ?? "").toLowerCase().trim();
  if (trap) {
    s = s.split(trap).join(" ");
    const local = trap.split("@")[0] ?? "";
    if (local.length >= 3) s = s.split(local).join(" ");
  }
  s = s.replace(/\s+/g, " ").trim();
  const prefix = /^(?:(?:re|fwd?|fw|aw|wg|tr|sv|vs|rif)(?:\[\d+\])?\s*:\s*)+/i;
  s = s.replace(prefix, "").trim();
  return s.replace(/\s+/g, " ");
}

/** 32-bit FNV-1a with a seed — two seeds give a 64-bit, sync, stable hash. */
function fnv1a32(s: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export interface SpamTrapFanoutKeyInput {
  subject: string | null | undefined;
  fromAddress: string | null | undefined;
  replyTo?: string | null;
  trapAddress?: string | null;
}

/**
 * Stable short key grouping one spam run's copies across trap addresses:
 * `stk_` + 16 hex of hash(normalised subject | sender domain). The sender
 * domain is the From registrable domain, or — when From is a freemail
 * address (gmail.com …) — the Reply-To's registrable domain if there is
 * one, else the freemail domain itself. Null when there is neither a
 * subject nor a sender domain to key on.
 */
export function deriveSpamTrapFanoutKey(input: SpamTrapFanoutKeyInput): string | null {
  const subject = normalizeSpamSubject(input.subject ?? "", input.trapAddress);
  const fromHost = hostOf(parseEmailAddress(input.fromAddress));
  let sender = regDomainOf(fromHost);
  if (fromHost && isFreemailDomain(fromHost)) {
    const replyHost = hostOf(parseEmailAddress(input.replyTo));
    if (replyHost) sender = regDomainOf(replyHost);
  }
  if (!subject && !sender) return null;
  const material = `${subject}|${sender ?? ""}`;
  const hex = (n: number): string => n.toString(16).padStart(8, "0");
  return `stk_${hex(fnv1a32(material, 0x811c9dc5))}${hex(fnv1a32(material, 0x9747b28c))}`;
}

// ─── Actor IOCs ─────────────────────────────────────────────────────

/** Our own mail / web domains — never an actor IOC. */
export const SPAM_TRAP_OWN_DOMAINS: readonly string[] = [
  "averrow.ca", "averrow.com", "trustradar.ca", "lrxradar.com",
];

/** Per-list caps on the stored IOC arrays. */
export const ACTOR_IOC_LIMITS = { emails: 10, phones: 10, wallets: 10 } as const;
/** Body length scanned for IOCs. */
const IOC_SCAN_MAX_CHARS = 100_000;

export interface ActorIocs {
  /** Reply-To address when its registrable domain differs from From's. */
  reply_to: string | null;
  emails: string[];
  /** E.164-style `+<digits>`. */
  phones: string[];
  wallets: { btc: string[]; eth: string[]; tron: string[] };
}

function isOwnDomain(host: string): boolean {
  return SPAM_TRAP_OWN_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

function pushCapped(list: string[], value: string, cap: number): void {
  if (list.length < cap && !list.includes(value)) list.push(value);
}

const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}/g;
// International numbers only: a leading '+', then 8–15 digits in groups
// separated by single space / dot / hyphen, optional (area). Without the
// '+' a date, amount or reference number would match.
const PHONE_RE = /(?<![\w+])\+\d{1,3}(?:[ .-]?\(?\d{1,4}\)?)(?:[ .-]?\d{2,5}){1,5}(?![\w])/g;
const ETH_RE = /(?<![0-9A-Za-z])0x[0-9a-fA-F]{40}(?![0-9A-Za-z])/g;
const BTC_BECH32_RE = /(?<![0-9A-Za-z])bc1[ac-hj-np-z02-9]{11,71}(?![0-9A-Za-z])/g;
const BTC_LEGACY_RE = /(?<![0-9A-Za-z])[13][1-9A-HJ-NP-Za-km-z]{25,34}(?![0-9A-Za-z])/g;
const TRON_RE = /(?<![0-9A-Za-z])T[1-9A-HJ-NP-Za-km-z]{33}(?![0-9A-Za-z])/g;

/** Base58 token that looks like a key, not a word: has upper, lower and a digit. */
function looksLikeBase58Key(s: string): boolean {
  return /[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s.slice(1));
}

export interface ActorIocInput {
  fromAddress: string | null | undefined;
  replyTo: string | null | undefined;
  trapAddress: string | null | undefined;
  body: string | null | undefined;
}

/**
 * Actor contact points from a capture's headers + decoded body. Returns
 * null when nothing was found (store NULL, not an empty object).
 */
export function extractActorIocs(input: ActorIocInput): ActorIocs | null {
  const fromAddr = parseEmailAddress(input.fromAddress);
  const fromReg = regDomainOf(hostOf(fromAddr));
  const trap = (input.trapAddress ?? "").toLowerCase().trim();

  const out: ActorIocs = { reply_to: null, emails: [], phones: [], wallets: { btc: [], eth: [], tron: [] } };

  const replyAddr = parseEmailAddress(input.replyTo);
  const replyHost = hostOf(replyAddr);
  if (replyAddr && replyHost && !isOwnDomain(replyHost) && regDomainOf(replyHost) !== fromReg) {
    out.reply_to = replyAddr;
  }

  const body = (input.body ?? "").slice(0, IOC_SCAN_MAX_CHARS);

  for (const m of body.matchAll(EMAIL_RE)) {
    const addr = m[0].toLowerCase().replace(/\.+$/, "");
    const host = hostOf(addr);
    if (!host || isOwnDomain(host)) continue;
    if (addr === trap || addr === fromAddr || addr === out.reply_to) continue;
    pushCapped(out.emails, addr, ACTOR_IOC_LIMITS.emails);
  }

  // Wallets and phones are read with URLs and addresses removed, so a
  // path segment or tracking token can't pass for one.
  const text = body
    .replace(/\b(?:https?|ftp):\/\/[^\s<>"']+/gi, " ")
    .replace(EMAIL_RE, " ");

  for (const m of text.matchAll(PHONE_RE)) {
    const digits = m[0].replace(/\D/g, "");
    if (digits.length < 9 || digits.length > 15) continue;
    pushCapped(out.phones, `+${digits}`, ACTOR_IOC_LIMITS.phones);
  }
  for (const m of text.matchAll(ETH_RE)) {
    pushCapped(out.wallets.eth, m[0].toLowerCase(), ACTOR_IOC_LIMITS.wallets);
  }
  for (const m of text.matchAll(BTC_BECH32_RE)) {
    pushCapped(out.wallets.btc, m[0], ACTOR_IOC_LIMITS.wallets);
  }
  for (const m of text.matchAll(BTC_LEGACY_RE)) {
    if (looksLikeBase58Key(m[0])) pushCapped(out.wallets.btc, m[0], ACTOR_IOC_LIMITS.wallets);
  }
  for (const m of text.matchAll(TRON_RE)) {
    if (looksLikeBase58Key(m[0])) pushCapped(out.wallets.tron, m[0], ACTOR_IOC_LIMITS.wallets);
  }

  const empty = !out.reply_to && out.emails.length === 0 && out.phones.length === 0
    && out.wallets.btc.length === 0 && out.wallets.eth.length === 0 && out.wallets.tron.length === 0;
  return empty ? null : out;
}

// ─── Geo (best-effort, I/O) ─────────────────────────────────────────

export interface SendingIpGeo {
  countryCode: string | null;
  city: string | null;
  lat: number | null;
  lng: number | null;
  asn: string | null;
  org: string | null;
}

const IPINFO_CACHE_TTL_S = 7 * 24 * 60 * 60;
const IPINFO_MISS = "MISS";

/**
 * ASN / org (and country / lat / lng when the local DB had none) from
 * ipinfo through the platform's existing budgeted helper (batchGeoLookup:
 * monthly KV quota, private IPs filtered). KV-cached per IP for 7 days so
 * one run fanning out across a dozen traps costs one lookup.
 */
async function ipinfoLookup(env: Env, ip: string): Promise<SendingIpGeo | null> {
  const key = `spam_trap:ipinfo:${ip}`;
  try {
    const cached = await env.CACHE.get(key, "text");
    if (cached === IPINFO_MISS) return null;
    if (cached) return JSON.parse(cached) as SendingIpGeo;
  } catch { /* cache miss */ }

  const { results, attempted } = await batchGeoLookup([ip], env.CACHE, env.IPINFO_TOKEN);
  const g = results.get(ip);
  const geo: SendingIpGeo | null = g
    ? { countryCode: g.countryCode, city: null, lat: g.lat, lng: g.lng, asn: g.as, org: g.org }
    : null;
  // Cache a miss only when the lookup was actually made (not quota-skipped).
  if (geo || attempted.has(ip)) {
    try {
      await env.CACHE.put(key, geo ? JSON.stringify(geo) : IPINFO_MISS, { expirationTtl: IPINFO_CACHE_TTL_S });
    } catch { /* non-fatal */ }
  }
  return geo;
}

/**
 * Geolocate a sending IP with the platform's existing sources: the local
 * GeoLite2 DB (GEOIP_DB, lookupGeoMmdb — country / city / lat / lng) first,
 * then ipinfo (lib/geoip.ts, the DMARC rollup's source) for the ASN / org
 * and anything the local DB lacked. IPv4 only (both sources are). Never
 * throws; null when nothing resolved.
 */
export async function geolocateSendingIp(env: Env, ip: string | null): Promise<SendingIpGeo | null> {
  if (!ip || !parseIpv4(ip) || !isPublicSendingIp(ip)) return null;
  const geo: SendingIpGeo = { countryCode: null, city: null, lat: null, lng: null, asn: null, org: null };
  try {
    const local = await lookupGeoMmdb(env, ip);
    if (local) {
      geo.countryCode = local.countryCode;
      geo.city = local.city;
      geo.lat = local.lat;
      geo.lng = local.lng;
      geo.asn = local.asn;
      geo.org = local.asnOrg;
    }
  } catch { /* best-effort */ }
  if (!geo.asn || !geo.countryCode || geo.lat === null) {
    try {
      const remote = await ipinfoLookup(env, ip);
      if (remote) {
        geo.countryCode = geo.countryCode ?? remote.countryCode;
        geo.lat = geo.lat ?? remote.lat;
        geo.lng = geo.lng ?? remote.lng;
        geo.asn = geo.asn ?? remote.asn;
        geo.org = geo.org ?? remote.org;
      }
    } catch { /* best-effort */ }
  }
  const any = Object.values(geo).some((v) => v !== null);
  return any ? geo : null;
}
