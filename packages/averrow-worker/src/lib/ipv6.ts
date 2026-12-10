/**
 * IPv6 literal parsing shared by the SSRF guard (lib/url-guard.ts), the
 * contact-form rate key (lib/contact-rate.ts, /64) and the clone-beacon
 * visitor buckets (lib/clone-beacon.ts, /48). One parser, so `::` expansion
 * and embedded-IPv4 tails are handled the same everywhere.
 */

/**
 * Parse an IPv6 literal (no brackets; a `%zone` suffix is dropped) into its
 * eight 16-bit groups, or null when it is not a valid IPv6 address. Accepts
 * `::` compression and an embedded dotted IPv4 tail (`::ffff:1.2.3.4`).
 */
export function parseIpv6Groups(raw: string): number[] | null {
  const addr = (raw.trim().toLowerCase().split("%")[0] ?? "");
  if (!addr.includes(":") || !/^[0-9a-f:.]+$/.test(addr)) return null;
  const halves = addr.split("::");
  if (halves.length > 2) return null;

  const toGroups = (part: string, allowV4Tail: boolean): number[] | null => {
    if (part === "") return [];
    const pieces = part.split(":");
    const out: number[] = [];
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i]!;
      if (p.includes(".")) {
        if (!allowV4Tail || i !== pieces.length - 1) return null;
        const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(p);
        if (!m) return null;
        const o = [m[1], m[2], m[3], m[4]].map(Number);
        if (o.some((n) => n > 255)) return null;
        out.push((o[0]! << 8) | o[1]!, (o[2]! << 8) | o[3]!);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };

  if (halves.length === 1) {
    const g = toGroups(halves[0]!, true);
    return g && g.length === 8 ? g : null;
  }
  const head = toGroups(halves[0]!, false);
  const tail = toGroups(halves[1]!, true);
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

/**
 * `x:y:…::/<bits>` for the first `groupCount` groups of an IPv6 literal
 * (3 → /48, 4 → /64), groups in lowercase hex without leading zeros, or null
 * when `raw` is not a valid IPv6 address.
 */
export function ipv6PrefixString(raw: string, groupCount: number): string | null {
  const groups = parseIpv6Groups(raw);
  if (!groups) return null;
  return `${groups.slice(0, groupCount).map((g) => g.toString(16)).join(":")}::/${groupCount * 16}`;
}

/**
 * The IPv4 address an IPv6 literal embeds in its low 32 bits as an
 * IPv4-mapped (`::ffff:a.b.c.d`) or IPv4-compatible (`::a.b.c.d`) address,
 * in any spelling (`::ffff:7f00:1` too), or the 6to4 address a `2002::/16`
 * literal embeds in bits 16–47. Returns `{ kind, ipv4 }` or null.
 */
export function ipv6EmbeddedIpv4(
  groups: readonly number[],
): { kind: "mapped" | "compatible" | "6to4"; ipv4: string } | null {
  if (groups.length !== 8) return null;
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  const zeroHead = groups.slice(0, 5).every((g) => g === 0);
  if (zeroHead && groups[5] === 0xffff) return { kind: "mapped", ipv4: v4(groups[6]!, groups[7]!) };
  // ::a.b.c.d (deprecated); :: and ::1 are not IPv4-compatible addresses.
  if (zeroHead && groups[5] === 0 && (groups[6] !== 0 || groups[7]! > 1)) {
    return { kind: "compatible", ipv4: v4(groups[6]!, groups[7]!) };
  }
  if (groups[0] === 0x2002) return { kind: "6to4", ipv4: v4(groups[1]!, groups[2]!) };
  return null;
}
