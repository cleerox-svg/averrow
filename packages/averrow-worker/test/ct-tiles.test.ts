// lib/ct-tiles.ts — static-ct-api tile client helpers used by the
// CertStream DO after certstream.calidog.io froze (2025-10-31).
//
// The fixture is four real TileLeaf entries (x509, precert, x509, precert)
// cut from Let's Encrypt Sycamore2027h1 data tile 6203745 on 2026-12-01;
// expected serials / issuers / dates / SANs / SHA-256 fingerprints were
// cross-checked with `openssl x509 -inform der`.

import { describe, it, expect } from "vitest";
import {
  CT_TILE_WIDTH,
  FALLBACK_LOG_LIST,
  activeTiledLogs,
  allocateTileBudget,
  checkpointUrl,
  dataTileUrl,
  extractCertFields,
  namesTileUrl,
  parseCheckpointSize,
  parseDataTile,
  parseNamesTile,
  parseTiledLogs,
  planCursor,
  selectTiledLogs,
  tilePath,
} from "../src/lib/ct-tiles";

import { fullFixtureTile, loadFixtureEntries } from "./ct-fixture";

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

describe("tilePath (tlog-tiles index encoding)", () => {
  it.each([
    [0, "000"],
    [7, "007"],
    [999, "999"],
    [1000, "x001/000"],
    [1234, "x001/234"],
    [4420515, "x004/x420/515"],
    [6203745, "x006/x203/745"],
    [1_000_000_000, "x001/x000/x000/000"],
  ])("%i → %s", (n, path) => {
    expect(tilePath(n)).toBe(path);
  });

  it("rejects negative / fractional indices", () => {
    expect(() => tilePath(-1)).toThrow();
    expect(() => tilePath(1.5)).toThrow();
  });

  it("builds data / names / checkpoint URLs with or without a trailing slash", () => {
    expect(dataTileUrl("https://mon.sycamore.ct.letsencrypt.org/2027h1/", 4420515))
      .toBe("https://mon.sycamore.ct.letsencrypt.org/2027h1/tile/data/x004/x420/515");
    expect(namesTileUrl("https://log.example/x", 3)).toBe("https://log.example/x/tile/names/003");
    expect(checkpointUrl("https://log.example/x")).toBe("https://log.example/x/checkpoint");
  });
});

describe("parseCheckpointSize", () => {
  it("reads line 2 as the tree size", () => {
    expect(parseCheckpointSize("log.sycamore.ct.letsencrypt.org/2026h2\n1131653515\nH0uSd6Qv=\n\n— sig\n")).toBe(1131653515);
  });
  it("returns null for garbage", () => {
    expect(parseCheckpointSize("origin\nnot-a-number\n")).toBeNull();
    expect(parseCheckpointSize("")).toBeNull();
    expect(parseCheckpointSize("origin\n-5\n")).toBeNull();
  });
});

describe("parseDataTile + extractCertFields (real entries)", () => {
  const buf = loadFixtureEntries();

  it("frames all four entries with their types", () => {
    const t = parseDataTile(buf, 4);
    expect(t.malformed).toBe(0);
    expect(t.entries.map((e) => e.isPrecert)).toEqual([false, true, false, true]);
    expect(t.entries.every((e) => e.timestamp === 1796164617648)).toBe(true);
    expect(t.entries.map((e) => e.certDer.length)).toEqual([1839, 641, 1334, 1637]);
  });

  it("x509 entry: SAN, serial, issuer O/CN, validity", () => {
    const [e] = parseDataTile(buf, 4).entries;
    expect(extractCertFields(e!.tbsDer)).toEqual({
      names: ["poltronieri.net"],
      subjectCn: "poltronieri.net",
      serialHex: "0B7CE1B97D66A3E9",
      issuerO: "GoDaddy.com",
      issuerCn: "GoDaddy TLS Intermediate CA DV - R1v1",
      notBefore: Date.UTC(2026, 11, 1, 21, 35, 3) / 1000,
      notAfter: Date.UTC(2027, 5, 17, 21, 35, 3) / 1000,
    });
  });

  it("x509 entry with a critical SAN extension and no subject CN", () => {
    const e = parseDataTile(buf, 4).entries[2]!;
    const f = extractCertFields(e.tbsDer)!;
    expect(f.subjectCn).toBeNull();
    expect(f.names).toEqual([
      "*.pcyeazz-auto-data-unlimited.centralus.azure.privatelink.snowflake.com",
      "*.pcyeazz-auto-data-unlimited.centralus.azure.snowflake.com",
    ]);
    expect(f.serialHex).toBe("06453B1045559A3890C8EAD802EBD1E0E492");
    expect(f.issuerO).toBe("Let's Encrypt");
    expect(f.issuerCn).toBe("YR1");
  });

  it("precert entry: fields come from the logged TBSCertificate", () => {
    const e = parseDataTile(buf, 4).entries[3]!;
    const f = extractCertFields(e.tbsDer)!;
    expect(f.serialHex).toBe("41F4DB412423CB906C2DAEE6451AF0B1");
    expect(f.issuerO).toBe("Amazon");
    expect(f.issuerCn).toBe("Amazon RSA 2048 S20");
    expect(f.names).toHaveLength(6);
    expect(f.names[0]).toBe("44cobhsmhyx60d7culrpwdb7et.mq-gamma.ap-southeast-6.amazonaws.com");
  });

  it("certDer is the exact cert / pre_certificate DER (SHA-256 matches openssl fingerprints)", async () => {
    const t = parseDataTile(buf, 4).entries;
    expect(await sha256Hex(t[0]!.certDer.slice())).toBe("04f8b87fbb5adc228b856ae5c88eea37d5d3749574c3c96126c4473ba467cd96");
    expect(await sha256Hex(t[3]!.certDer.slice())).toBe("a1ad3f26cf58c4f05a1723936cac1f5382fe631b7fccd2ca863633dec14323de");
  });

  it("a truncated tile keeps the framed entries and counts the rest malformed", () => {
    const cut = buf.subarray(0, buf.length - 10);
    const t = parseDataTile(cut, 4);
    expect(t.entries).toHaveLength(3);
    expect(t.malformed).toBe(1);
  });

  it("corrupt DER inside a well-framed entry is rejected per entry, not per tile", () => {
    const copy = buf.slice();
    const t = parseDataTile(copy, 4);
    // Overwrite the TBS SEQUENCE tag of entry 1 (precert) in place.
    const off = t.entries[1]!.tbsDer.byteOffset;
    copy[off] = 0x04;
    const again = parseDataTile(copy, 4);
    expect(again.malformed).toBe(0);
    expect(extractCertFields(again.entries[1]!.tbsDer)).toBeNull();
    expect(extractCertFields(again.entries[0]!.tbsDer)).not.toBeNull();
    expect(extractCertFields(again.entries[3]!.tbsDer)).not.toBeNull();
  });

  it("an unknown entry_type stops framing", () => {
    const copy = buf.slice();
    copy[9] = 7; // entry 0's entry_type low byte
    const t = parseDataTile(copy, 4);
    expect(t.entries).toHaveLength(0);
    expect(t.malformed).toBe(4);
  });

  it("parses a full 256-entry tile quickly (alarm CPU budget)", () => {
    const tile = fullFixtureTile();
    const t0 = performance.now();
    const rounds = 20;
    for (let r = 0; r < rounds; r++) {
      const t = parseDataTile(tile);
      expect(t.entries).toHaveLength(CT_TILE_WIDTH);
      expect(t.malformed).toBe(0);
      for (const e of t.entries) expect(extractCertFields(e.tbsDer)).not.toBeNull();
    }
    const msPerTile = (performance.now() - t0) / rounds;
    // ~1 ms/tile measured locally; generous bound for slow CI.
    expect(msPerTile).toBeLessThan(50);
  });
});

describe("parseNamesTile", () => {
  it("keeps one position per line; DNS first, CN fallback, bad lines counted", () => {
    const text = [
      JSON.stringify({ Timestamp: 1, Subject: { CommonName: "a.example" }, DNS: ["a.example", "www.a.example"] }),
      JSON.stringify({ Timestamp: 2, Subject: { CommonName: "cn-only.example" } }),
      JSON.stringify({ Timestamp: 3 }),
      "{not json",
      JSON.stringify({ Timestamp: 5, DNS: ["e.example"] }),
      "",
    ].join("\n");
    const t = parseNamesTile(text);
    expect(t.malformed).toBe(1);
    expect(t.entries.map((e) => e.position)).toEqual([0, 1, 2, 3, 4]);
    expect(t.entries.map((e) => e.names)).toEqual([
      ["a.example", "www.a.example"], ["cn-only.example"], [], [], ["e.example"],
    ]);
  });
});

describe("log list selection", () => {
  const list = {
    operators: [
      {
        name: "Op A",
        tiled_logs: [
          { description: "A 2026h2", monitoring_url: "https://a.example/2026h2", state: { usable: {} }, temporal_interval: { start_inclusive: "2026-07-01T00:00:00Z", end_exclusive: "2027-01-01T00:00:00Z" } },
          { description: "A 2027h1", monitoring_url: "https://a.example/2027h1/", state: { usable: {} }, temporal_interval: { start_inclusive: "2027-01-01T00:00:00Z", end_exclusive: "2027-07-01T00:00:00Z" } },
          { description: "A 2028h1", monitoring_url: "https://a.example/2028h1/", state: { qualified: {} }, temporal_interval: { start_inclusive: "2028-01-01T00:00:00Z", end_exclusive: "2028-07-01T00:00:00Z" } },
          { description: "A 2026h1 expired", monitoring_url: "https://a.example/2026h1/", state: { usable: {} }, temporal_interval: { start_inclusive: "2026-01-01T00:00:00Z", end_exclusive: "2026-07-01T00:00:00Z" } },
          { description: "A retired", monitoring_url: "https://a.example/ret/", state: { retired: {} }, temporal_interval: { start_inclusive: "2026-07-01T00:00:00Z", end_exclusive: "2027-07-01T00:00:00Z" } },
          { description: "A pending", monitoring_url: "https://a.example/pend/", state: { pending: {} }, temporal_interval: { start_inclusive: "2026-07-01T00:00:00Z", end_exclusive: "2027-07-01T00:00:00Z" } },
          { description: "no interval", monitoring_url: "https://a.example/x/", state: { usable: {} } },
          { description: "http", monitoring_url: "http://a.example/y/", state: { usable: {} }, temporal_interval: { start_inclusive: "2026-07-01T00:00:00Z", end_exclusive: "2027-07-01T00:00:00Z" } },
        ],
      },
      { name: "RFC6962 only", logs: [{ url: "https://old.example/" }] },
      "garbage",
    ],
  };
  const now = Date.parse("2026-12-01T12:00:00Z");

  it("keeps usable/qualified tiled logs that receive new certs (interval overlaps now..now+horizon)", () => {
    const sel = selectTiledLogs(list, now);
    expect(sel.map((l) => l.description)).toEqual(["A 2026h2", "A 2027h1"]);
    expect(sel[0]!.url).toBe("https://a.example/2026h2/"); // trailing slash normalized
    expect(sel[0]!.operator).toBe("Op A");
  });

  it("a long enough horizon includes later shards; expired shards never", () => {
    const sel = selectTiledLogs(list, now, 800);
    expect(sel.map((l) => l.description)).toEqual(["A 2026h2", "A 2027h1", "A 2028h1"]);
  });

  it("rolls over automatically: after 2027-01-01 the 2026h2 shard drops out", () => {
    const later = activeTiledLogs(parseTiledLogs(list), Date.parse("2027-01-02T00:00:00Z"));
    expect(later.map((l) => l.description)).toEqual(["A 2027h1"]);
  });

  it("non-list input yields nothing", () => {
    expect(parseTiledLogs(null)).toEqual([]);
    expect(parseTiledLogs({ operators: "x" })).toEqual([]);
  });

  it("the hardcoded fallback selects the high-volume 2027h1 shards today", () => {
    const sel = selectTiledLogs(FALLBACK_LOG_LIST, now);
    const urls = sel.map((l) => l.url);
    expect(urls).toContain("https://mon.sycamore.ct.letsencrypt.org/2027h1/");
    expect(urls).toContain("https://storage.googleapis.com/parcelyard2027h1.prod.certificate.transparency.goog/");
    expect(urls).toContain("https://halloumi2026h2a.mon.ct.ipng.ch/");
    expect(urls.every((u) => u.startsWith("https://") && u.endsWith("/"))).toBe(true);
    expect(new Set(urls).size).toBe(urls.length);
  });
});

describe("planCursor", () => {
  it("a new log starts at the current end (no backfill)", () => {
    expect(planCursor(null, 256 * 100 + 17, 32, 96)).toEqual({ startTile: 100, count: 0, skippedEntries: 0, lagTiles: 0 });
  });

  it("reads only full tiles, capped per alarm, and reports remaining lag", () => {
    expect(planCursor(100, 256 * 105 + 200, 32, 96)).toEqual({ startTile: 100, count: 5, skippedEntries: 0, lagTiles: 0 });
    expect(planCursor(100, 256 * 150, 32, 96)).toEqual({ startTile: 100, count: 32, skippedEntries: 0, lagTiles: 18 });
  });

  it("nothing to do when the cursor is at the end", () => {
    expect(planCursor(100, 256 * 100 + 255, 32, 96)).toEqual({ startTile: 100, count: 0, skippedEntries: 0, lagTiles: 0 });
  });

  it("skips forward when too far behind and counts the skipped entries", () => {
    const p = planCursor(100, 256 * 300, 32, 96);
    expect(p).toEqual({ startTile: 268, count: 32, skippedEntries: 168 * 256, lagTiles: 0 });
  });

  it("clamps a cursor past the end (log reset / list change)", () => {
    expect(planCursor(500, 256 * 300, 32, 96)).toEqual({ startTile: 300, count: 0, skippedEntries: 0, lagTiles: 0 });
  });
});

describe("allocateTileBudget", () => {
  it("round-robins so one busy log cannot take the whole budget", () => {
    expect(allocateTileBudget([30, 2, 30, 0], 10)).toEqual([4, 2, 4, 0]);
  });
  it("grants everything when the budget suffices", () => {
    expect(allocateTileBudget([3, 1, 2], 100)).toEqual([3, 1, 2]);
  });
  it("zero budget grants nothing", () => {
    expect(allocateTileBudget([3, 1], 0)).toEqual([0, 0]);
  });
});
