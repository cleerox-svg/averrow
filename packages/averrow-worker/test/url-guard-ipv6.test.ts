import { describe, expect, it } from "vitest";
import { ipv6BlockReason, resolvedIpBlockReason, validateOutboundWebhookUrl, pageFetchHostStaticBlockReason } from "../src/lib/url-guard";
import { ipv6EmbeddedIpv4, ipv6PrefixString, parseIpv6Groups } from "../src/lib/ipv6";

describe("parseIpv6Groups", () => {
  it.each([
    ["::", [0, 0, 0, 0, 0, 0, 0, 0]],
    ["::1", [0, 0, 0, 0, 0, 0, 0, 1]],
    ["2001:db8::1", [0x2001, 0xdb8, 0, 0, 0, 0, 0, 1]],
    ["::ffff:7f00:1", [0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]],
    ["::ffff:127.0.0.1", [0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]],
    ["fe80::1%eth0", [0xfe80, 0, 0, 0, 0, 0, 0, 1]],
    ["1:2:3:4:5:6:7:8", [1, 2, 3, 4, 5, 6, 7, 8]],
  ])("%s", (raw, want) => {
    expect(parseIpv6Groups(raw)).toEqual(want);
  });

  it.each(["", "1:2:3", "1::2::3", "1:2:3:4:5:6:7:8:9", "::g", "1.2.3.4", "::1.2.3.4:5", "12345::1", "1:2:3:4:5:6:7::8"])(
    "rejects %s",
    (raw) => {
      expect(parseIpv6Groups(raw)).toBeNull();
    },
  );

  it("prefix strings", () => {
    expect(ipv6PrefixString("2001:db8:abcd:12::1", 3)).toBe("2001:db8:abcd::/48");
    expect(ipv6PrefixString("2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd".toLowerCase(), 4)).toBe("2001:db8:1:2::/64");
    expect(ipv6PrefixString("nope", 4)).toBeNull();
  });

  it("embedded IPv4", () => {
    expect(ipv6EmbeddedIpv4(parseIpv6Groups("::ffff:7f00:1")!)).toEqual({ kind: "mapped", ipv4: "127.0.0.1" });
    expect(ipv6EmbeddedIpv4(parseIpv6Groups("::7f00:1")!)).toEqual({ kind: "compatible", ipv4: "127.0.0.1" });
    expect(ipv6EmbeddedIpv4(parseIpv6Groups("2002:0a00:0001::1")!)).toEqual({ kind: "6to4", ipv4: "10.0.0.1" });
    expect(ipv6EmbeddedIpv4(parseIpv6Groups("::1")!)).toBeNull();
    expect(ipv6EmbeddedIpv4(parseIpv6Groups("2001:db8::1")!)).toBeNull();
  });
});

describe("ipv6BlockReason — embedded IPv4 forms", () => {
  it.each([
    "::ffff:7f00:1", // ::ffff:127.0.0.1, hex form (what URL serialises)
    "::ffff:a00:1", // 10.0.0.1
    "::ffff:a9fe:a9fe", // 169.254.169.254 metadata
    "::7f00:1", // IPv4-compatible 127.0.0.1
    "::a00:1",
    "::127.0.0.1",
    "2002:7f00:1::1", // 6to4 embedding 127.0.0.1
    "2002:c0a8:101::", // 6to4 embedding 192.168.1.1
    "2002:a9fe:a9fe::1", // 6to4 embedding 169.254.169.254
    "0:0:0:0:0:0:0:1",
    "0::0",
  ])("blocks %s", (addr) => {
    expect(ipv6BlockReason(addr)).not.toBeNull();
  });

  it("blocks every IPv4-mapped / -compatible address, even with a public IPv4", () => {
    expect(ipv6BlockReason("::ffff:808:808")).toMatch(/IPv4-mapped/);
    expect(ipv6BlockReason("::808:808")).toMatch(/IPv4-compatible/);
  });

  it("allows public 6to4 and ordinary public IPv6", () => {
    expect(ipv6BlockReason("2002:808:808::1")).toBeNull();
    expect(ipv6BlockReason("2606:4700:4700::1111")).toBeNull();
  });

  it("the webhook and page-fetch guards see the hex forms", () => {
    expect(validateOutboundWebhookUrl("https://[::ffff:127.0.0.1]/x").ok).toBe(false);
    expect(validateOutboundWebhookUrl("https://[::ffff:7f00:1]/x").ok).toBe(false);
    expect(validateOutboundWebhookUrl("https://[2002:7f00:1::1]/x").ok).toBe(false);
    expect(validateOutboundWebhookUrl("https://[2606:4700:4700::1111]/x").ok).toBe(true);
    expect(pageFetchHostStaticBlockReason("[::7f00:1]")).not.toBeNull();
    expect(resolvedIpBlockReason("2002:a00:1::1")).not.toBeNull();
  });
});
