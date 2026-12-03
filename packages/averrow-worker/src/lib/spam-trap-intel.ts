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
import { WORKER_ROUTED_MAIL_DOMAINS } from "../honeypot";

// ─── Received headers / sending IP ──────────────────────────────────

/**
 * `by` host of the hop our MX (Cloudflare Email Routing) added: exactly
 * cloudflare-email.net / mx.cloudflare.net or a subdomain, followed by
 * whitespace, `;`, `(` or the end — not `evil-cloudflare-email.net` or
 * `mx.cloudflare.net.evil.tld`.
 */
const OUR_MX_BY_RE = /\bby\s+(?:[\w-]+\.)*(?:cloudflare-email\.net|mx\.cloudflare\.net)(?=[\s;(]|$)/i;

/**
 * Cloudflare's hop form: `from <helo> (<connecting ip>) by …`. Only the
 * parenthesised IP right after the HELO token is the connecting client;
 * the HELO token itself (which may be `[8.8.8.8]`) is sender-chosen.
 */
const CF_HOP_RE = /^\s*from\s+(\S+)\s+\(\s*(?:ipv6:)?([0-9a-f:.]+)\s*\)\s+by\s/i;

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

/** The hop our MX added: the first (topmost) Received whose `by` is Cloudflare's MX. */
function ourMxHop(received: readonly string[]): string | null {
  return received.find((r) => OUR_MX_BY_RE.test(r)) ?? null;
}

/**
 * The public IP of the client that delivered the message to our MX: the
 * parenthesised connecting IP of the Cloudflare-added hop
 * (`from <helo> (<ip>) by cloudflare-email.net`). Null when there is no
 * Cloudflare hop or it isn't in that form — every other Received header
 * is written by the sender and can't be trusted. Never returns a private
 * / loopback / reserved address.
 */
export function extractSendingIp(received: readonly string[]): string | null {
  const hop = ourMxHop(received);
  if (!hop) return null;
  const m = hop.match(CF_HOP_RE);
  if (!m) return null;
  const raw = m[2] ?? "";
  const ip = parseIpv4(raw) ?? parseIpv6(raw);
  return ip && isPublicSendingIp(ip) ? ip : null;
}

/**
 * The HELO/EHLO name the sending client gave our MX: the token before the
 * connecting IP in the Cloudflare hop. Null without a Cloudflare hop, or
 * when the HELO is an IP literal.
 */
export function extractHeloHostname(received: readonly string[]): string | null {
  const hop = ourMxHop(received);
  if (!hop) return null;
  const m = hop.match(CF_HOP_RE);
  if (!m) return null;
  const cleaned = (m[1] ?? "").replace(/^[[(]|[\])]$/g, "").toLowerCase();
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

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Stored subject length (spam_trap_captures.subject is substring(0, 500)). */
export const SPAM_TRAP_SUBJECT_MAX = 500;

/**
 * Subject as one campaign sees it: repeated reply/forward prefixes
 * (Re:, RE:, Fwd:, FW:, Fw:, AW:, WG:, TR:, also `Re[2]:`) stripped,
 * the trap recipient's full address removed, and its local part removed
 * as a whole word only when it looks generated (has a digit or hyphen,
 * e.g. `support-fp01`) — a run that greets each trap by name still
 * groups, while "Your account information" sent to info@ is untouched.
 * Whitespace collapsed, lowercased.
 */
export function normalizeSpamSubject(subject: string, trapAddress?: string | null): string {
  let s = (subject ?? "").toLowerCase();
  const trap = (trapAddress ?? "").toLowerCase().trim();
  if (trap) {
    s = s.split(trap).join(" ");
    const local = trap.split("@")[0] ?? "";
    if (local.length >= 3 && /[\d-]/.test(local)) {
      s = s.replace(new RegExp(`(?<![\\w.-])${escapeRegExp(local)}(?![\\w.-])`, "g"), " ");
    }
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
 * subject nor a sender domain to key on, or when the subject is empty and
 * the only sender evidence is a freemail domain.
 */
export function deriveSpamTrapFanoutKey(input: SpamTrapFanoutKeyInput): string | null {
  // Keyed on the stored (truncated) subject so live and backfilled rows agree.
  const subject = normalizeSpamSubject((input.subject ?? "").substring(0, SPAM_TRAP_SUBJECT_MAX), input.trapAddress);
  const fromHost = hostOf(parseEmailAddress(input.fromAddress));
  let sender = regDomainOf(fromHost);
  if (fromHost && isFreemailDomain(fromHost)) {
    const replyHost = hostOf(parseEmailAddress(input.replyTo));
    if (replyHost) sender = regDomainOf(replyHost);
    // No subject, freemail From, no Reply-To: "gmail.com" alone would merge
    // every unrelated empty-subject message into one key.
    else if (!subject) return null;
  }
  if (!subject && !sender) return null;
  const material = `${subject}|${sender ?? ""}`;
  const hex = (n: number): string => n.toString(16).padStart(8, "0");
  return `stk_${hex(fnv1a32(material, 0x811c9dc5))}${hex(fnv1a32(material, 0x9747b28c))}`;
}

// ─── Actor IOCs ─────────────────────────────────────────────────────

/** Our own mail / web domains — never an actor IOC: the Worker-routed trap
 *  domains (src/honeypot.ts) plus averrow.com (Google Workspace MX). */
export const SPAM_TRAP_OWN_DOMAINS: readonly string[] = [...WORKER_ROUTED_MAIL_DOMAINS, "averrow.com"];

/** Per-list caps on the stored IOC arrays. */
export const ACTOR_IOC_LIMITS = { emails: 10, phones: 10, wallets: 10 } as const;
/** Body length scanned for IOCs. */
export const IOC_SCAN_MAX_CHARS = 32_000;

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
// International numbers only: a '+' (not inside a token) and a digit, then
// digit groups joined by a single space / hyphen that must be followed by a
// digit or '(' — so "+234 803 123 4567 - 24/7" stops before " - 24/7".
// The digit count (9–15, E.164) is checked in code. Linear: the separator
// class and the group class are disjoint, and the groups are bounded.
const PHONE_RE = /(?<![\w+])\+\d[\d().]*(?:[ -][\d(][\d().]*){0,6}/g;
const ETH_RE = /(?<![0-9A-Za-z])0x[0-9a-fA-F]{40}(?![0-9A-Za-z])/g;
// Case-insensitive (bech32 is all-lower or all-upper; the validator
// lowercases and rejects mixed case via the checksum).
const BTC_BECH32_RE = /(?<![0-9A-Za-z])bc1[ac-hj-np-z02-9]{11,71}(?![0-9A-Za-z])/gi;
const BTC_LEGACY_RE = /(?<![0-9A-Za-z])[13][1-9A-HJ-NP-Za-km-z]{25,34}(?![0-9A-Za-z])/g;
const TRON_RE = /(?<![0-9A-Za-z])T[1-9A-HJ-NP-Za-km-z]{33}(?![0-9A-Za-z])/g;
/**
 * E.164 digits (9–15) of a PHONE_RE match, or null. A trailing
 * SPACE-separated group is dropped when the text right after the match is
 * `/` or a word ("… 4567 24/7", "… 900123 24 hours"), the group has ≤ 2
 * digits and fewer than the group before it, and the rest still has ≥ 9
 * digits: that group is "24/7" / "24 hours", not part of the number. (So
 * "+234 803 123 4567 or …" and "+33 1 23 45 67 89 call …" are kept whole.)
 */
function phoneDigits(match: string, after: string): string | null {
  let m = match;
  if (after.startsWith("/") || /^\s+[A-Za-z]/.test(after)) {
    const groups = m.split(" ");
    const last = (groups[groups.length - 1] ?? "").replace(/\D/g, "");
    const prev = (groups[groups.length - 2] ?? "").replace(/\D/g, "");
    const head = groups.slice(0, -1).join(" ");
    if (groups.length > 1 && last.length <= 2 && last.length < prev.length
        && head.replace(/\D/g, "").length >= 9) {
      m = head;
    }
  }
  const digits = m.replace(/\D/g, "");
  return digits.length < 9 || digits.length > 15 ? null : digits;
}

/** A line that is still a base64 block (an undecoded part): skipped. */
const BASE64_LINE_RE = /^[A-Za-z0-9+/=]{64,}$/;

/** Max Base58Check candidates checksummed per message. */
const BASE58_CHECK_MAX = 100;

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58Decode(s: string): Uint8Array | null {
  let n = 0n;
  for (const ch of s) {
    const v = BASE58_ALPHABET.indexOf(ch);
    if (v < 0) return null;
    n = n * 58n + BigInt(v);
  }
  const bytes: number[] = [];
  while (n > 0n) { bytes.unshift(Number(n % 256n)); n /= 256n; }
  for (const ch of s) { if (ch === "1") bytes.unshift(0); else break; }
  return new Uint8Array(bytes);
}

/**
 * Base58Check: 25 bytes = version + 20-byte hash + 4-byte checksum, where
 * the checksum is the first 4 bytes of SHA-256(SHA-256(version + hash)).
 * BTC legacy: version 0x00 (P2PKH) or 0x05 (P2SH); TRON: 0x41.
 */
async function isBase58CheckAddress(s: string, versions: readonly number[]): Promise<boolean> {
  const b = base58Decode(s);
  if (!b || b.length !== 25 || !versions.includes(b[0]!)) return false;
  const payload = b.slice(0, 21);
  const h1 = await crypto.subtle.digest("SHA-256", payload);
  const h2 = new Uint8Array(await crypto.subtle.digest("SHA-256", h1));
  for (let i = 0; i < 4; i++) if (h2[i] !== b[21 + i]) return false;
  return true;
}

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function bech32Polymod(values: number[]): number {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i]!;
  }
  return chk >>> 0;
}

/** Segwit address checksum (BIP-173 bech32 for v0, BIP-350 bech32m for v1+). */
export function isValidBech32BtcAddress(addr: string): boolean {
  const s = addr.toLowerCase();
  const pos = s.lastIndexOf("1");
  if (s.slice(0, pos) !== "bc" || s.length > 90) return false;
  const data: number[] = [];
  for (const ch of s.slice(pos + 1)) {
    const v = BECH32_CHARSET.indexOf(ch);
    if (v < 0) return false;
    data.push(v);
  }
  if (data.length < 7) return false;
  const hrp = [...s.slice(0, pos)];
  const expanded = [...hrp.map((c) => c.charCodeAt(0) >> 5), 0, ...hrp.map((c) => c.charCodeAt(0) & 31)];
  const pm = bech32Polymod([...expanded, ...data]);
  const witnessVersion = data[0]!;
  if (witnessVersion === 0) return pm === 1;
  if (witnessVersion <= 16) return pm === 0x2bc830a3;
  return false;
}

export interface ActorIocInput {
  fromAddress: string | null | undefined;
  replyTo: string | null | undefined;
  trapAddress: string | null | undefined;
  /** DECODED text body (never a raw base64 / binary part). */
  body: string | null | undefined;
}

/**
 * Actor contact points from a capture's headers + decoded body. Returns
 * null when nothing was found (store NULL, not an empty object). Legacy
 * BTC and TRON wallets must pass Base58Check, bc1 wallets their bech32 /
 * bech32m checksum, so random base64 / tokens don't read as wallets.
 */
export async function extractActorIocs(input: ActorIocInput): Promise<ActorIocs | null> {
  const fromAddr = parseEmailAddress(input.fromAddress);
  const fromReg = regDomainOf(hostOf(fromAddr));
  const trap = (input.trapAddress ?? "").toLowerCase().trim();

  const out: ActorIocs = { reply_to: null, emails: [], phones: [], wallets: { btc: [], eth: [], tron: [] } };

  const replyAddr = parseEmailAddress(input.replyTo);
  const replyHost = hostOf(replyAddr);
  if (replyAddr && replyHost && !isOwnDomain(replyHost) && regDomainOf(replyHost) !== fromReg) {
    out.reply_to = replyAddr;
  }

  const body = (input.body ?? "")
    .slice(0, IOC_SCAN_MAX_CHARS)
    .split(/\r?\n/)
    .filter((line) => !BASE64_LINE_RE.test(line.trim()))
    .join("\n");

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
    const digits = phoneDigits(m[0], text.slice(m.index + m[0].length, m.index + m[0].length + 32));
    if (digits === null) continue;
    pushCapped(out.phones, `+${digits}`, ACTOR_IOC_LIMITS.phones);
  }
  for (const m of text.matchAll(ETH_RE)) {
    pushCapped(out.wallets.eth, m[0].toLowerCase(), ACTOR_IOC_LIMITS.wallets);
  }
  for (const m of text.matchAll(BTC_BECH32_RE)) {
    // bech32 is case-insensitive: store lower case so BC1Q… / bc1q… dedupe.
    if (isValidBech32BtcAddress(m[0])) pushCapped(out.wallets.btc, m[0].toLowerCase(), ACTOR_IOC_LIMITS.wallets);
  }
  // Bounded checksum work per message (two SHA-256 digests per candidate).
  let checks = 0;
  for (const m of text.matchAll(BTC_LEGACY_RE)) {
    if (out.wallets.btc.length >= ACTOR_IOC_LIMITS.wallets || ++checks > BASE58_CHECK_MAX) break;
    if (await isBase58CheckAddress(m[0], [0x00, 0x05])) pushCapped(out.wallets.btc, m[0], ACTOR_IOC_LIMITS.wallets);
  }
  for (const m of text.matchAll(TRON_RE)) {
    if (out.wallets.tron.length >= ACTOR_IOC_LIMITS.wallets || ++checks > BASE58_CHECK_MAX) break;
    if (await isBase58CheckAddress(m[0], [0x41])) pushCapped(out.wallets.tron, m[0], ACTOR_IOC_LIMITS.wallets);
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
 * Spam-trap ipinfo lookups per UTC day. ipinfo's 45K/month budget
 * (GEO_MONTHLY_LIMIT, lib/geoip.ts) is shared with threat enrichment and
 * the DMARC rollup, so the trap takes at most this many; past it the
 * capture keeps the local GeoIP answer only.
 */
export const SPAM_TRAP_IPINFO_DAILY_CAP = 200;

/**
 * Reserve one spam-trap ipinfo lookup against the daily cap (KV counter,
 * UTC day — the reserveWorkersAiCall pattern, lib/workers-ai.ts).
 * Best-effort (KV is eventually consistent); a KV failure fails CLOSED.
 */
export async function reserveSpamTrapIpinfoLookup(env: Env, now: Date = new Date()): Promise<boolean> {
  if (!env.CACHE) return false;
  const key = `spam_trap:ipinfo_calls:${now.toISOString().slice(0, 10)}`;
  try {
    const used = Number((await env.CACHE.get(key)) ?? "0") || 0;
    if (used >= SPAM_TRAP_IPINFO_DAILY_CAP) return false;
    await env.CACHE.put(key, String(used + 1), { expirationTtl: 2 * 86_400 });
    return true;
  } catch {
    return false;
  }
}

/**
 * ASN / org (and country / lat / lng when the local DB had none) from
 * ipinfo through the platform's existing budgeted helper (batchGeoLookup:
 * monthly KV quota, private IPs filtered), behind the spam-trap daily cap.
 * KV-cached per IP for 7 days so one run fanning out across a dozen traps
 * costs one lookup. A miss is cached only when ipinfo ANSWERED without a
 * location; a 429 / HTTP error / timeout is not cached and is retried.
 */
async function ipinfoLookup(env: Env, ip: string): Promise<SendingIpGeo | null> {
  const key = `spam_trap:ipinfo:${ip}`;
  try {
    const cached = await env.CACHE.get(key, "text");
    if (cached === IPINFO_MISS) return null;
    if (cached) return JSON.parse(cached) as SendingIpGeo;
  } catch { /* cache miss */ }

  if (!(await reserveSpamTrapIpinfoLookup(env))) return null;

  const { results, answeredEmpty } = await batchGeoLookup([ip], env.CACHE, env.IPINFO_TOKEN);
  const g = results.get(ip);
  const geo: SendingIpGeo | null = g
    ? { countryCode: g.countryCode, city: null, lat: g.lat, lng: g.lng, asn: g.as, org: g.org }
    : null;
  if (geo || answeredEmpty.has(ip)) {
    try {
      await env.CACHE.put(key, geo ? JSON.stringify(geo) : IPINFO_MISS, { expirationTtl: IPINFO_CACHE_TTL_S });
    } catch { /* non-fatal */ }
  }
  return geo;
}

/**
 * Geolocate a sending IP with the platform's existing sources: the local
 * GeoLite2 DB (GEOIP_DB, lookupGeoMmdb — country / city / lat / lng; the
 * import stores no ASN) first, then ipinfo (lib/geoip.ts, the DMARC
 * rollup's source; capped per day) for the ASN / org and anything the
 * local DB lacked. IPv4 only (both sources are). Never throws; null when
 * nothing resolved. Callers run it AFTER the capture INSERT.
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

// ─── Decoded text body (IOC input) ──────────────────────────────────

const MIME_MAX_DEPTH = 5;
/** MIME parts visited per message (all levels). */
const MIME_MAX_PARTS = 100;
/** Encoded characters decoded per text part — enough for IOC_SCAN_MAX_CHARS. */
const PART_DECODE_MAX_CHARS = 64_000;
/** Header block length read per part (a part with no blank line is all "headers"). */
const PART_HEADER_MAX_CHARS = 16_000;

const UTF8 = new TextDecoder("utf-8");

/** Header block + body of an entity starting at `start` in `raw` (no copy of
 *  the part before slicing; the blank-line search is bounded to the header cap). */
function splitHeadersBody(raw: string, start = 0): { headers: string; body: string } {
  const re = /\r?\n\r?\n/g;
  re.lastIndex = start;
  const m = re.exec(raw);
  if (!m || m.index - start > PART_HEADER_MAX_CHARS) {
    return { headers: raw.slice(start, start + PART_HEADER_MAX_CHARS), body: "" };
  }
  return { headers: raw.slice(start, m.index), body: raw.slice(m.index + m[0].length) };
}

function headerValue(headers: string, name: string): string {
  const unfolded = headers.replace(/\r?\n[ \t]+/g, " ");
  const m = unfolded.match(new RegExp(`^${name}:[ \\t]*(.*)$`, "im"));
  return (m?.[1] ?? "").trim();
}

/** Quoted-printable → text. Each run of `=XX` escapes is one UTF-8 decode;
 *  everything else is kept as-is (no per-character work). */
function decodeQp(text: string): string {
  const s = text.slice(0, PART_DECODE_MAX_CHARS).replace(/=\r?\n/g, "");
  return s.replace(/(?:=[0-9A-Fa-f]{2})+/g, (run) => {
    const bytes = new Uint8Array(run.length / 3);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16);
    return UTF8.decode(bytes);
  });
}

function decodeB64(text: string): string | null {
  try {
    // Line breaks are ~3% of a wrapped base64 body; read a little extra raw,
    // then decode whole 4-char quanta only.
    const compact = text.slice(0, Math.ceil(PART_DECODE_MAX_CHARS * 1.1)).replace(/\s+/g, "");
    const bin = atob(compact.slice(0, Math.min(compact.length, PART_DECODE_MAX_CHARS) & ~3));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return UTF8.decode(bytes);
  } catch {
    return null;
  }
}

interface WalkState { out: string[]; chars: number; parts: number }

function textOfEntity(headers: string, body: string, depth: number, st: WalkState): void {
  if (st.chars >= IOC_SCAN_MAX_CHARS || ++st.parts > MIME_MAX_PARTS) return;
  const ct = headerValue(headers, "content-type").toLowerCase();
  const type = (ct.split(";")[0] ?? "").trim() || "text/plain"; // RFC 2045 default
  if (type.startsWith("multipart/")) {
    if (depth >= MIME_MAX_DEPTH) return;
    const b = headerValue(headers, "content-type").match(/boundary\s*=\s*"?([^";\r\n]+)"?/i)?.[1];
    if (!b) return;
    const delim = `--${b.trim()}`;
    // split with a limit stops scanning the body after MIME_MAX_PARTS parts.
    const parts = body.split(delim, MIME_MAX_PARTS + 1).slice(1);
    for (const part of parts) {
      if (st.chars >= IOC_SCAN_MAX_CHARS || st.parts >= MIME_MAX_PARTS) return;
      if (part.startsWith("--")) break; // closing delimiter
      // Skip the rest of the delimiter line without copying the part.
      const lead = /^[ \t]*\r?\n/.exec(part.slice(0, 256));
      const { headers: ph, body: pb } = splitHeadersBody(part, lead ? lead[0].length : 0);
      textOfEntity(ph, pb, depth + 1, st);
    }
    return;
  }
  if (type !== "text/plain" && type !== "text/html") return; // attachments, images, …
  if (/attachment/i.test(headerValue(headers, "content-disposition"))) return;
  const cte = headerValue(headers, "content-transfer-encoding").toLowerCase();
  let text: string | null;
  if (cte === "base64") text = decodeB64(body);
  else if (cte === "quoted-printable") text = decodeQp(body);
  else text = body.slice(0, PART_DECODE_MAX_CHARS);
  if (text === null) return;
  const room = IOC_SCAN_MAX_CHARS - st.chars;
  const kept = text.length > room ? text.slice(0, room) : text;
  st.out.push(kept);
  st.chars += kept.length + 1;
}

/**
 * The message's text/plain + text/html content, transfer-decoded (base64,
 * quoted-printable), walking nested multiparts and skipping every non-text
 * or attachment part. Bounded: ≤ MIME_MAX_PARTS parts, ≤ PART_DECODE_MAX_CHARS
 * decoded per part, and the walk stops once IOC_SCAN_MAX_CHARS of text are
 * collected (the IOC scan reads no more). Used as the IOC scan input so raw base64 (an
 * undecoded body or an attachment) never reaches the wallet regexes.
 * (spam-trap.ts's extractBody, which feeds URL extraction and the stored
 * preview, is unchanged.)
 */
export function extractDecodedTextBody(rawText: string): string {
  const { headers, body } = splitHeadersBody(rawText);
  const st: WalkState = { out: [], chars: 0, parts: 0 };
  textOfEntity(headers, body, 0, st);
  return st.out.join("\n").slice(0, IOC_SCAN_MAX_CHARS);
}
