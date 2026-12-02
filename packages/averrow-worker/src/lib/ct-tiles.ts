/**
 * Static CT (tiled Certificate Transparency log) client helpers — pure,
 * no I/O, unit-tested in test/ct-tiles.test.ts.
 *
 * Used by the CertStream Durable Object (durableObjects/CertStreamMonitor.ts),
 * which tails public CT logs directly since the public certstream.calidog.io
 * WebSocket froze on 2025-10-31 (it stayed "connected" but sent nothing).
 *
 * Specs:
 *   - https://c2sp.org/static-ct-api   (checkpoint, data tiles, TileLeaf)
 *   - https://c2sp.org/tlog-tiles      (tile index path encoding)
 *   - Sunlight "names tiles" extension (tile/names/<N>, JSON lines of
 *     Subject CN + DNS SANs; ~25x smaller than the data tile):
 *     https://github.com/FiloSottile/sunlight/blob/main/names-tiles.md
 *   - Chrome log list v3: https://www.gstatic.com/ct/log_list/v3/log_list.json
 *
 * TileLeaf (static-ct-api §Log entries; TimestampedEntry is RFC 6962 §3.4):
 *
 *   uint64 timestamp; uint16 entry_type;            // 0 = x509, 1 = precert
 *   x509:    opaque cert<1..2^24-1>
 *   precert: opaque issuer_key_hash[32]; opaque tbs_certificate<1..2^24-1>
 *   opaque extensions<0..2^16-1>
 *   precert only: opaque pre_certificate<1..2^24-1>
 *   opaque certificate_chain<0..2^16-1>              // 32-byte fingerprints
 */

/** Entries per full tile (tlog-tiles: tile height 8). */
export const CT_TILE_WIDTH = 256;

// ─── Tile path encoding ─────────────────────────────────────────────

/**
 * tlog-tiles index path: zero-padded 3-digit elements, `x` prefix on all
 * but the last. 4420515 → "x004/x420/515", 0 → "000", 1234 → "x001/234".
 */
export function tilePath(index: number): string {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error(`invalid tile index ${index}`);
  const parts: string[] = [];
  let n = index;
  do {
    parts.unshift(String(n % 1000).padStart(3, '0'));
    n = Math.floor(n / 1000);
  } while (n > 0);
  return parts.map((p, i) => (i < parts.length - 1 ? `x${p}` : p)).join('/');
}

/** `<monitoring_url>tile/data/<N>` for a full tile. */
export function dataTileUrl(monitoringUrl: string, index: number): string {
  return `${withSlash(monitoringUrl)}tile/data/${tilePath(index)}`;
}

/** `<monitoring_url>tile/names/<N>` for a full tile (Sunlight extension). */
export function namesTileUrl(monitoringUrl: string, index: number): string {
  return `${withSlash(monitoringUrl)}tile/names/${tilePath(index)}`;
}

export function checkpointUrl(monitoringUrl: string): string {
  return `${withSlash(monitoringUrl)}checkpoint`;
}

function withSlash(u: string): string {
  return u.endsWith('/') ? u : `${u}/`;
}

/** Tree size from a checkpoint body (line 1 origin, line 2 decimal size). */
export function parseCheckpointSize(text: string): number | null {
  const line = text.split('\n')[1]?.trim() ?? '';
  if (!/^\d{1,15}$/.test(line)) return null;
  const n = Number(line);
  return Number.isSafeInteger(n) ? n : null;
}

// ─── Log list ───────────────────────────────────────────────────────

export interface CtTiledLog {
  /** Stable key: the monitoring URL with a trailing slash. */
  url: string;
  description: string;
  operator: string;
  /** temporal_interval, epoch ms. */
  startMs: number;
  endMs: number;
}

/**
 * How far past `now` a log's temporal interval may start and still receive
 * newly issued certificates. A log holds certificates whose notAfter falls
 * in its interval, so a cert issued today lands in the shard covering
 * today + its validity — NOT in the shard covering today. With TLS leaf
 * validity capped at 200 days since 2026-03-15 (CA/B ballot SC-081; 100 days
 * from 2027-03-15), shards starting within ~200 days carry all new issuance.
 * Measured 2026-12-01: the 2026h2 shards (interval covering now) took ~150
 * entries/s across ten logs; the 2027h1 shards ~2,300/s.
 */
export const CT_NEW_ISSUANCE_HORIZON_DAYS = 200;

const SELECTABLE_STATES = new Set(['usable', 'qualified']);

/**
 * Every static-ct-api log in a Chrome v3 log list (`operators[].tiled_logs`)
 * in state usable or qualified, with a parseable temporal interval and an
 * https monitoring URL. Malformed rows are ignored; a non-list input returns
 * []. Interval filtering is separate (activeTiledLogs) so a list stored once
 * a day can be re-filtered on every alarm.
 */
export function parseTiledLogs(list: unknown): CtTiledLog[] {
  const out: CtTiledLog[] = [];
  if (!isRecord(list) || !Array.isArray(list.operators)) return out;
  const seen = new Set<string>();
  for (const op of list.operators) {
    if (!isRecord(op) || !Array.isArray(op.tiled_logs)) continue;
    const operator = typeof op.name === 'string' ? op.name : 'unknown';
    for (const log of op.tiled_logs) {
      if (!isRecord(log)) continue;
      const mon = log.monitoring_url;
      if (typeof mon !== 'string' || !/^https:\/\//.test(mon)) continue;
      const state = log.state;
      if (!isRecord(state) || !Object.keys(state).some((k) => SELECTABLE_STATES.has(k))) continue;
      const ti = log.temporal_interval;
      if (!isRecord(ti)) continue;
      const startMs = typeof ti.start_inclusive === 'string' ? Date.parse(ti.start_inclusive) : NaN;
      const endMs = typeof ti.end_exclusive === 'string' ? Date.parse(ti.end_exclusive) : NaN;
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
      const url = withSlash(mon);
      if (seen.has(url)) continue;
      seen.add(url);
      out.push({
        url,
        description: typeof log.description === 'string' ? log.description : url,
        operator,
        startMs,
        endMs,
      });
    }
  }
  return out;
}

/**
 * The logs receiving newly issued certificates at `nowMs`: temporal
 * interval ends after now and starts before now + horizonDays. New shards
 * enter as they come within the horizon; expired shards drop out.
 */
export function activeTiledLogs(
  logs: readonly CtTiledLog[],
  nowMs: number,
  horizonDays: number = CT_NEW_ISSUANCE_HORIZON_DAYS,
): CtTiledLog[] {
  const horizonEnd = nowMs + horizonDays * 86_400_000;
  return logs.filter((l) => l.endMs > nowMs && l.startMs < horizonEnd);
}

/** parseTiledLogs + activeTiledLogs. */
export function selectTiledLogs(
  list: unknown,
  nowMs: number,
  horizonDays: number = CT_NEW_ISSUANCE_HORIZON_DAYS,
): CtTiledLog[] {
  return activeTiledLogs(parseTiledLogs(list), nowMs, horizonDays);
}

/**
 * Hardcoded fallback (Chrome log list v3 as of 2026-12-01, usable/qualified
 * tiled logs) used only when the live list can't be fetched and nothing is
 * stored. Filtered through activeTiledLogs like the live list, so expired
 * shards drop out on their own; it simply stops covering new shards after
 * 2027-06, which is why the live list is refreshed daily.
 */
export const FALLBACK_LOG_LIST = {
  operators: [
    { name: 'Google', tiled_logs: shards('https://storage.googleapis.com/{n}.prod.certificate.transparency.goog/', ['parcelyard', 'plumbersarms'], ['2026h2', '2027h1', '2027h2']) },
    { name: "Let's Encrypt", tiled_logs: [
      tl('https://mon.sycamore.ct.letsencrypt.org/2026h2/', '2026-06-18', '2026-12-17'),
      tl('https://mon.sycamore.ct.letsencrypt.org/2027h1/', '2026-12-17', '2027-06-18'),
      tl('https://mon.sycamore.ct.letsencrypt.org/2027h2/', '2027-06-18', '2027-12-16'),
      tl('https://mon.willow.ct.letsencrypt.org/2026h2/', '2026-06-17', '2026-12-16'),
      tl('https://mon.willow.ct.letsencrypt.org/2027h1/', '2026-12-16', '2027-06-17'),
      tl('https://mon.willow.ct.letsencrypt.org/2027h2/', '2027-06-17', '2027-12-15'),
    ] },
    { name: 'Sectigo', tiled_logs: shards('https://{n}.mon.ct.sectigo.com/', ['monument', 'statue'], ['2027h1', '2027h2']) },
    { name: 'TrustAsia', tiled_logs: [tl('https://luoshu2027.trustasia.com/luoshu2027/', '2026-12-24', '2028-01-08')] },
    { name: 'Geomys', tiled_logs: shards('https://{n}.skylight.geomys.org/', ['tuscolo', 'trastevere'], ['2026h2', '2027h1', '2027h2']) },
    { name: 'IPng Networks', tiled_logs: [
      tl('https://halloumi2026h2a.mon.ct.ipng.ch/', '2026-07-01', '2027-01-01'),
      ...shards('https://{n}.mon.ct.ipng.ch/', ['halloumi'], ['2027h1', '2027h2']),
      ...shards('https://{n}.mon.ct.ipng.ch/', ['gouda'], ['2026h2', '2027h1', '2027h2']),
    ] },
    { name: 'Microsec', tiled_logs: shards('https://{n}.mon.ct.e-szigno.hu/', ['eszigno'], ['2026h2', '2027h1', '2027h2']) },
    { name: 'GoDaddy', tiled_logs: shards('https://ct-log-api.godaddy.com/{n}/', ['aquamarine'], ['2026h2', '2027h1', '2027h2']) },
    { name: 'HARICA', tiled_logs: shards('https://selene.mon.ct.harica.eu/{n}/', ['selene'], ['2027h1', '2027h2']) },
  ],
};

function tl(url: string, start: string, end: string) {
  return {
    description: url,
    monitoring_url: url,
    state: { usable: {} },
    temporal_interval: { start_inclusive: `${start}T00:00:00Z`, end_exclusive: `${end}T00:00:00Z` },
  };
}

function shards(tpl: string, names: string[], halves: string[]) {
  const out: ReturnType<typeof tl>[] = [];
  for (const name of names) {
    for (const h of halves) {
      const year = Number(h.slice(0, 4));
      const first = h.endsWith('h1');
      out.push(tl(
        tpl.replace('{n}', `${name}${h}`),
        first ? `${year}-01-01` : `${year}-07-01`,
        first ? `${year}-07-01` : `${year + 1}-01-01`,
      ));
    }
  }
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ─── Cursor planning ────────────────────────────────────────────────

export interface CursorPlan {
  /** First tile to fetch this alarm. */
  startTile: number;
  /** Tiles to fetch this alarm (startTile .. startTile+count-1). */
  count: number;
  /** Entries jumped over because the log was too far behind. */
  skippedEntries: number;
  /** Full tiles still behind after this alarm's work (lag). */
  lagTiles: number;
}

/**
 * Plan one log's work from its cursor (next full tile to read; null = new
 * log) and its checkpoint tree size. Only full tiles are read: a partial
 * tail tile is picked up once it fills (≤ ~15 s on a busy log).
 *
 * - New log → start at the current end (no backfill), nothing to read.
 * - More than `maxLagTiles` behind → jump to `fullTiles - perLogCap` and
 *   count the jumped entries as skipped (one slow log never stalls the
 *   rest, and we never fall permanently behind).
 * - A cursor past the end (log list changed under us / shrunken
 *   checkpoint) is clamped back to the end.
 */
export function planCursor(
  cursor: number | null,
  treeSize: number,
  perLogCap: number,
  maxLagTiles: number,
): CursorPlan {
  const fullTiles = Math.floor(treeSize / CT_TILE_WIDTH);
  if (cursor === null || cursor > fullTiles) {
    return { startTile: fullTiles, count: 0, skippedEntries: 0, lagTiles: 0 };
  }
  let start = cursor;
  let skipped = 0;
  if (fullTiles - start > maxLagTiles) {
    const jumpTo = Math.max(start, fullTiles - perLogCap);
    skipped = (jumpTo - start) * CT_TILE_WIDTH;
    start = jumpTo;
  }
  const count = Math.min(perLogCap, fullTiles - start);
  return { startTile: start, count, skippedEntries: skipped, lagTiles: fullTiles - start - count };
}

/**
 * Split a global tile budget across logs round-robin (one tile per log per
 * pass) so a single high-volume log cannot take the whole budget. Returns
 * the granted count per input position (≤ its want).
 */
export function allocateTileBudget(wants: readonly number[], budget: number): number[] {
  const grant = wants.map(() => 0);
  let left = Math.max(0, budget);
  let progressed = true;
  while (left > 0 && progressed) {
    progressed = false;
    for (let i = 0; i < wants.length && left > 0; i++) {
      if (grant[i]! < wants[i]!) {
        grant[i]!++;
        left--;
        progressed = true;
      }
    }
  }
  return grant;
}

// ─── Data tile parsing ──────────────────────────────────────────────

export interface CtTileEntry {
  /** Position within the tile (0..255). */
  position: number;
  /** Log timestamp, epoch ms. */
  timestamp: number;
  isPrecert: boolean;
  /**
   * The certificate DER for x509 entries, or the pre_certificate DER for
   * precert entries (SHA-256 of it = the cert fingerprint). A view into the
   * tile buffer; copy before keeping it.
   */
  certDer: Uint8Array;
  /** TBSCertificate DER (precert: the log's signed_entry tbs). */
  tbsDer: Uint8Array;
}

export interface ParsedDataTile {
  entries: CtTileEntry[];
  /** Entries that could not be framed (the remainder of a broken tile). */
  malformed: number;
}

/**
 * Split a data tile into TileLeaf entries. A framing error stops the walk
 * (the next boundary can't be found) and the rest of the expected entries
 * count as malformed; DER problems inside one entry are left for
 * extractCertFields to reject per entry.
 */
export function parseDataTile(buf: Uint8Array, expected: number = CT_TILE_WIDTH): ParsedDataTile {
  const entries: CtTileEntry[] = [];
  let o = 0;
  const len = buf.length;
  const u16 = (p: number) => (buf[p]! << 8) | buf[p + 1]!;
  const u24 = (p: number) => (buf[p]! << 16) | (buf[p + 1]! << 8) | buf[p + 2]!;
  while (o < len) {
    if (o + 10 > len) break;
    const hi = ((buf[o]! << 24) >>> 0) + (buf[o + 1]! << 16) + (buf[o + 2]! << 8) + buf[o + 3]!;
    const lo = ((buf[o + 4]! << 24) >>> 0) + (buf[o + 5]! << 16) + (buf[o + 6]! << 8) + buf[o + 7]!;
    const timestamp = hi * 4294967296 + lo;
    const entryType = u16(o + 8);
    o += 10;
    let tbsDer: Uint8Array;
    let certDer: Uint8Array;
    if (entryType === 0) {
      if (o + 3 > len) break;
      const l = u24(o); o += 3;
      if (l === 0 || o + l > len) break;
      certDer = buf.subarray(o, o + l);
      o += l;
      const tbs = certificateTbs(certDer);
      tbsDer = tbs ?? new Uint8Array(0);
    } else if (entryType === 1) {
      if (o + 35 > len) break;
      o += 32; // issuer_key_hash
      const l = u24(o); o += 3;
      if (l === 0 || o + l > len) break;
      tbsDer = buf.subarray(o, o + l);
      o += l;
      certDer = new Uint8Array(0); // filled after extensions
    } else {
      break; // unknown entry type: framing unknown
    }
    if (o + 2 > len) break;
    const extLen = u16(o); o += 2 + extLen;
    if (o > len) break;
    if (entryType === 1) {
      if (o + 3 > len) break;
      const l = u24(o); o += 3;
      if (l === 0 || o + l > len) break;
      certDer = buf.subarray(o, o + l);
      o += l;
    }
    if (o + 2 > len) break;
    const chainLen = u16(o); o += 2 + chainLen;
    if (o > len) break;
    entries.push({ position: entries.length, timestamp, isPrecert: entryType === 1, certDer, tbsDer });
  }
  return { entries, malformed: Math.max(0, expected - entries.length) };
}

// ─── Minimal DER walker ─────────────────────────────────────────────

interface Tlv {
  tag: number;
  /** Content start / end offsets within the buffer. */
  start: number;
  end: number;
}

/** Read one TLV at `p`; null if it doesn't fit inside `limit`. */
function readTlv(b: Uint8Array, p: number, limit: number): Tlv | null {
  if (p + 2 > limit) return null;
  const tag = b[p]!;
  if ((tag & 0x1f) === 0x1f) return null; // multi-byte tags never occur in X.509
  let l = b[p + 1]!;
  let q = p + 2;
  if (l & 0x80) {
    const n = l & 0x7f;
    if (n === 0 || n > 4 || q + n > limit) return null;
    l = 0;
    for (let i = 0; i < n; i++) l = l * 256 + b[q + i]!;
    q += n;
  }
  const end = q + l;
  if (end > limit) return null;
  return { tag, start: q, end };
}

/** TBSCertificate view inside a Certificate DER (first element of the outer SEQUENCE). */
export function certificateTbs(cert: Uint8Array): Uint8Array | null {
  const outer = readTlv(cert, 0, cert.length);
  if (!outer || outer.tag !== 0x30) return null;
  const tbs = readTlv(cert, outer.start, outer.end);
  if (!tbs || tbs.tag !== 0x30) return null;
  // Include the TBS header so the result is itself a TBS DER.
  return cert.subarray(outer.start, tbs.end);
}

const OID_CN = [0x55, 0x04, 0x03];
const OID_O = [0x55, 0x04, 0x0a];
const OID_SAN = [0x55, 0x1d, 0x11];

function oidEquals(b: Uint8Array, t: Tlv, oid: readonly number[]): boolean {
  if (t.tag !== 0x06 || t.end - t.start !== oid.length) return false;
  for (let i = 0; i < oid.length; i++) if (b[t.start + i] !== oid[i]) return false;
  return true;
}

const utf8 = new TextDecoder('utf-8', { fatal: false });

function decodeString(b: Uint8Array, t: Tlv): string {
  const s = b.subarray(t.start, t.end);
  switch (t.tag) {
    case 0x1e: { // BMPString (UTF-16BE)
      let out = '';
      for (let i = 0; i + 1 < s.length; i += 2) out += String.fromCharCode((s[i]! << 8) | s[i + 1]!);
      return out;
    }
    case 0x14: // T61String — treat as latin1 (chunked: no spread of a large array)
      return latin1(s);
    default: // UTF8String, PrintableString, IA5String, …
      return utf8.decode(s);
  }
}

/** Latin-1 decode in bounded chunks (`fromCharCode(...bigArray)` throws RangeError). */
function latin1(s: Uint8Array): string {
  let out = '';
  for (let i = 0; i < s.length; i += 4096) {
    out += String.fromCharCode.apply(null, Array.from(s.subarray(i, i + 4096)));
  }
  return out;
}

function ascii(b: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < end; i++) out += String.fromCharCode(b[i]!);
  return out;
}

/** CN / O from an X.501 Name (SEQUENCE OF SET OF AttributeTypeAndValue). */
function readName(b: Uint8Array, name: Tlv): { cn: string | null; o: string | null } {
  let cn: string | null = null;
  let o: string | null = null;
  let p = name.start;
  while (p < name.end) {
    const set = readTlv(b, p, name.end);
    if (!set) break;
    p = set.end;
    let q = set.start;
    while (q < set.end) {
      const atv = readTlv(b, q, set.end);
      if (!atv) break;
      q = atv.end;
      const oid = readTlv(b, atv.start, atv.end);
      if (!oid) continue;
      const val = readTlv(b, oid.end, atv.end);
      if (!val) continue;
      if (cn === null && oidEquals(b, oid, OID_CN)) cn = decodeString(b, val);
      else if (o === null && oidEquals(b, oid, OID_O)) o = decodeString(b, val);
    }
  }
  return { cn, o };
}

/** UTCTime / GeneralizedTime → epoch seconds (null if unparseable). */
function readTime(b: Uint8Array, t: Tlv): number | null {
  const s = ascii(b, t.start, t.end);
  let m: RegExpExecArray | null;
  if (t.tag === 0x17 && (m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?Z$/.exec(s))) {
    const yy = Number(m[1]);
    const ms = Date.UTC(yy >= 50 ? 1900 + yy : 2000 + yy, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0));
    return Math.floor(ms / 1000);
  }
  if (t.tag === 0x18 && (m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.\d+)?Z$/.exec(s))) {
    const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
    return Math.floor(ms / 1000);
  }
  return null;
}

export interface CtCertFields {
  /** dNSName SANs as logged (fallback: [subject CN] when no SAN). */
  names: string[];
  subjectCn: string | null;
  /** Uppercase hex, leading 0x00 sign byte stripped (calidog's format). */
  serialHex: string;
  issuerO: string | null;
  issuerCn: string | null;
  /** Epoch seconds. */
  notBefore: number | null;
  notAfter: number | null;
}

/**
 * Pull the monitor-relevant fields from a TBSCertificate. Returns null on
 * malformed DER (the caller skips and counts the entry).
 */
export function extractCertFields(tbsDer: Uint8Array): CtCertFields | null {
  // Never throws: one hostile / odd certificate must not take out its tile.
  try {
    return extractCertFieldsUnchecked(tbsDer);
  } catch {
    return null;
  }
}

function extractCertFieldsUnchecked(tbsDer: Uint8Array): CtCertFields | null {
  const b = tbsDer;
  const tbs = readTlv(b, 0, b.length);
  if (!tbs || tbs.tag !== 0x30) return null;
  let p = tbs.start;
  let t = readTlv(b, p, tbs.end);
  if (!t) return null;
  if (t.tag === 0xa0) { // [0] EXPLICIT version
    p = t.end;
    t = readTlv(b, p, tbs.end);
    if (!t) return null;
  }
  if (t.tag !== 0x02) return null; // serialNumber
  let ss = t.start;
  if (t.end - ss > 1 && b[ss] === 0) ss++;
  let serialHex = '';
  for (let i = ss; i < t.end; i++) serialHex += b[i]!.toString(16).padStart(2, '0');
  serialHex = serialHex.toUpperCase();
  p = t.end;
  const sigAlg = readTlv(b, p, tbs.end);
  if (!sigAlg || sigAlg.tag !== 0x30) return null;
  const issuer = readTlv(b, sigAlg.end, tbs.end);
  if (!issuer || issuer.tag !== 0x30) return null;
  const validity = readTlv(b, issuer.end, tbs.end);
  if (!validity || validity.tag !== 0x30) return null;
  const subject = readTlv(b, validity.end, tbs.end);
  if (!subject || subject.tag !== 0x30) return null;
  const spki = readTlv(b, subject.end, tbs.end);
  if (!spki || spki.tag !== 0x30) return null;

  const nb = readTlv(b, validity.start, validity.end);
  const na = nb ? readTlv(b, nb.end, validity.end) : null;
  const iss = readName(b, issuer);
  const subj = readName(b, subject);

  const names: string[] = [];
  p = spki.end;
  while (p < tbs.end) {
    const f = readTlv(b, p, tbs.end);
    if (!f) return null;
    p = f.end;
    if (f.tag !== 0xa3) continue; // [1]/[2] unique IDs
    const exts = readTlv(b, f.start, f.end);
    if (!exts || exts.tag !== 0x30) return null;
    let q = exts.start;
    while (q < exts.end) {
      const ext = readTlv(b, q, exts.end);
      if (!ext) return null;
      q = ext.end;
      const oid = readTlv(b, ext.start, ext.end);
      if (!oid || !oidEquals(b, oid, OID_SAN)) continue;
      let v = readTlv(b, oid.end, ext.end);
      if (v && v.tag === 0x01) v = readTlv(b, v.end, ext.end); // critical BOOLEAN
      if (!v || v.tag !== 0x04) return null;
      const gns = readTlv(b, v.start, v.end);
      if (!gns || gns.tag !== 0x30) return null;
      let r = gns.start;
      while (r < gns.end) {
        const gn = readTlv(b, r, gns.end);
        if (!gn) return null;
        r = gn.end;
        if (gn.tag === 0x82) names.push(ascii(b, gn.start, gn.end)); // dNSName
      }
    }
  }
  if (names.length === 0 && subj.cn) names.push(subj.cn);

  return {
    names,
    subjectCn: subj.cn,
    serialHex,
    issuerO: iss.o,
    issuerCn: iss.cn,
    notBefore: nb ? readTime(b, nb) : null,
    notAfter: na ? readTime(b, na) : null,
  };
}

// ─── Names tiles ────────────────────────────────────────────────────

export interface CtNamesEntry {
  position: number;
  timestamp: number;
  names: string[];
}

/**
 * Parse a Sunlight names tile (one JSON object per line, one line per
 * entry, same order as the data tile). A line without names (the log
 * couldn't extract them) or that fails to parse yields `names: []` and
 * still occupies its position.
 */
export function parseNamesTile(text: string): { entries: CtNamesEntry[]; malformed: number } {
  const entries: CtNamesEntry[] = [];
  let malformed = 0;
  const lines = text.split('\n');
  for (const line of lines) {
    if (line.length === 0) continue;
    const position = entries.length;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformed++;
      entries.push({ position, timestamp: 0, names: [] });
      continue;
    }
    if (!isRecord(parsed)) {
      malformed++;
      entries.push({ position, timestamp: 0, names: [] });
      continue;
    }
    const ts = typeof parsed.Timestamp === 'number' ? parsed.Timestamp : 0;
    const names: string[] = [];
    if (Array.isArray(parsed.DNS)) for (const d of parsed.DNS) if (typeof d === 'string') names.push(d);
    if (names.length === 0 && isRecord(parsed.Subject) && typeof parsed.Subject.CommonName === 'string') {
      names.push(parsed.Subject.CommonName);
    }
    entries.push({ position, timestamp: ts, names });
  }
  return { entries, malformed };
}
