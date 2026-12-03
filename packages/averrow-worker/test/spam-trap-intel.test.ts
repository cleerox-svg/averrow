import { describe, it, expect } from "vitest";
import {
  extractReceivedHeaders, extractSendingIp, extractHeloHostname, isPublicSendingIp,
  normalizeSpamSubject, deriveSpamTrapFanoutKey, extractActorIocs, parseEmailAddress,
  ACTOR_IOC_LIMITS,
} from "../src/lib/spam-trap-intel";

const CF_RAW = [
  "Received: from mail.nash-yug.ru (168.113.175.63)",
  "        by cloudflare-email.net (cloudflare) id fKBV9HH7Nydp",
  "        for <support-fp01@averrow.ca>; Mon, 01 Dec 2026 10:00:00 +0000",
  "Received: from [127.0.0.1] (localhost [127.0.0.1])",
  "        by mail.nash-yug.ru (Postfix) with ESMTPSA id 1234",
  "        for <support-fp01@averrow.ca>; Mon, 01 Dec 2026 09:59:58 +0000",
  "Received: from relay.example.net (relay.example.net [203.0.114.9])",
  "        by mail.nash-yug.ru; Mon, 01 Dec 2026 09:59:50 +0000",
  "From: Barrister John <john@nash-yug.ru>",
  "Subject: Re: RE: Fwd:  URGENT   business proposal",
  "",
  "Body here",
].join("\r\n");

describe("extractReceivedHeaders", () => {
  it("returns every Received header, unfolded, top first", () => {
    const r = extractReceivedHeaders(CF_RAW);
    expect(r).toHaveLength(3);
    expect(r[0]).toBe(
      "from mail.nash-yug.ru (168.113.175.63) by cloudflare-email.net (cloudflare) id fKBV9HH7Nydp for <support-fp01@averrow.ca>; Mon, 01 Dec 2026 10:00:00 +0000",
    );
    expect(r[1]).toContain("from [127.0.0.1]");
  });

  it("handles LF-only messages", () => {
    expect(extractReceivedHeaders(CF_RAW.replace(/\r\n/g, "\n"))).toHaveLength(3);
  });
});

describe("extractSendingIp", () => {
  it("reads the (ip) of the hop Cloudflare's MX added", () => {
    expect(extractSendingIp(extractReceivedHeaders(CF_RAW))).toBe("168.113.175.63");
  });

  it("does not take an earlier relay's IP even when it is public", () => {
    const received = [
      "from mx.attacker.example (198.51.99.7) by cloudflare-email.net (cloudflare) id x for <a@averrow.ca>; date",
      "from relay (relay [8.8.8.8]) by mx.attacker.example; date",
    ];
    expect(extractSendingIp(received)).toBe("198.51.99.7");
  });

  it("accepts [ip] and IPv6 in the Cloudflare hop", () => {
    expect(extractSendingIp([
      "from host.example (host.example [45.33.32.156]) by cloudflare-email.net (cloudflare) id x; d",
    ])).toBe("45.33.32.156");
    expect(extractSendingIp([
      "from host6.example (2a01:4f8:c17:1::1) by cloudflare-email.net (cloudflare) id x; d",
    ])).toBe("2a01:4f8:c17:1::1");
    expect(extractSendingIp([
      "from host6.example ([IPv6:2606:4700::6810:84e5]) by cloudflare-email.net; d",
    ])).toBe("2606:4700::6810:84e5");
  });

  it("never returns loopback / private / reserved addresses", () => {
    for (const ip of ["127.0.0.1", "172.22.1.14", "10.0.0.5", "192.168.1.1", "100.64.0.1", "169.254.1.1", "::1", "fe80::1", "fd00::1"]) {
      expect(extractSendingIp([`from x (${ip}) by cloudflare-email.net (cloudflare) id y; d`])).toBeNull();
    }
  });

  it("falls back to the first public from-clause IP without a Cloudflare hop", () => {
    expect(extractSendingIp([
      "from [127.0.0.1] (localhost [127.0.0.1]) by internal; d",
      "from relay.example (relay.example [93.184.216.34]) by mx.other.example; d",
    ])).toBe("93.184.216.34");
    expect(extractSendingIp([])).toBeNull();
  });

  it("ignores IPs that only appear in the by-clause", () => {
    expect(extractSendingIp(["from nohost by mx (1.2.3.4); d"])).toBeNull();
  });
});

describe("isPublicSendingIp", () => {
  it("accepts routable IPv4 / global-unicast IPv6", () => {
    expect(isPublicSendingIp("168.113.175.63")).toBe(true);
    expect(isPublicSendingIp("2a01:4f8::1")).toBe(true);
    expect(isPublicSendingIp("::ffff:8.8.8.8")).toBe(true);
  });
  it("rejects private, reserved, documentation and malformed", () => {
    for (const ip of [
      "127.0.0.1", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1",
      "100.127.0.1", "169.254.0.1", "224.0.0.1", "255.255.255.255", "192.0.2.1", "198.51.100.2",
      "203.0.113.3", "198.18.0.1", "256.1.1.1", "1.2.3", "::", "::1", "fc00::1", "fe80::1",
      "ff02::1", "2001:db8::1", "::ffff:127.0.0.1", "not-an-ip",
    ]) {
      expect(isPublicSendingIp(ip), ip).toBe(false);
    }
  });
});

describe("extractHeloHostname", () => {
  it("takes the from-token of the Cloudflare hop", () => {
    expect(extractHeloHostname(extractReceivedHeaders(CF_RAW))).toBe("mail.nash-yug.ru");
  });
  it("prefers an explicit helo=", () => {
    expect(extractHeloHostname([
      "from rdns.example (helo=Fake.Host [45.1.2.3]) by cloudflare-email.net; d",
    ])).toBe("fake.host");
  });
  it("returns null for an IP-literal HELO", () => {
    expect(extractHeloHostname(["from [45.1.2.3] (45.1.2.3) by cloudflare-email.net; d"])).toBeNull();
  });
});

describe("normalizeSpamSubject", () => {
  it("strips repeated reply/forward prefixes, collapses whitespace, lowercases", () => {
    expect(normalizeSpamSubject("Re: RE: Fwd:  URGENT   business proposal")).toBe("urgent business proposal");
    expect(normalizeSpamSubject("FW: Re[2]: Hello")).toBe("hello");
    expect(normalizeSpamSubject("  Hello\tthere ")).toBe("hello there");
  });
  it("removes the trap recipient from the subject", () => {
    expect(normalizeSpamSubject("Dear support-fp01, your fund", "support-fp01@averrow.ca")).toBe("dear , your fund");
  });
  it("does not strip prefixes in the middle", () => {
    expect(normalizeSpamSubject("Payment re: invoice")).toBe("payment re: invoice");
  });
});

describe("deriveSpamTrapFanoutKey", () => {
  it("groups one run's fan-out across trap addresses", () => {
    const a = deriveSpamTrapFanoutKey({
      subject: "Re: URGENT business proposal", fromAddress: "John <john@mail.nash-yug.ru>",
      trapAddress: "support-fp01@averrow.ca",
    });
    const b = deriveSpamTrapFanoutKey({
      subject: "URGENT  business proposal", fromAddress: "john@nash-yug.ru",
      trapAddress: "billing-hp417@trustradar.ca",
    });
    expect(a).toMatch(/^stk_[0-9a-f]{16}$/);
    expect(a).toBe(b);
  });

  it("separates different subjects and different sender domains", () => {
    const base = { subject: "Hello", fromAddress: "a@one.example" };
    expect(deriveSpamTrapFanoutKey(base)).not.toBe(deriveSpamTrapFanoutKey({ ...base, subject: "Hi" }));
    expect(deriveSpamTrapFanoutKey(base)).not.toBe(deriveSpamTrapFanoutKey({ ...base, fromAddress: "a@two.example" }));
  });

  it("uses the Reply-To domain when From is freemail", () => {
    const k1 = deriveSpamTrapFanoutKey({ subject: "Fund", fromAddress: "x@gmail.com", replyTo: "y@scam.example" });
    const k2 = deriveSpamTrapFanoutKey({ subject: "Fund", fromAddress: "z@yahoo.com", replyTo: "<w@scam.example>" });
    const k3 = deriveSpamTrapFanoutKey({ subject: "Fund", fromAddress: "x@gmail.com", replyTo: "y@other.example" });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
  });

  it("keeps the From domain when Reply-To is ignored (non-freemail From)", () => {
    const k1 = deriveSpamTrapFanoutKey({ subject: "S", fromAddress: "a@corp.example", replyTo: "b@x.example" });
    const k2 = deriveSpamTrapFanoutKey({ subject: "S", fromAddress: "a@corp.example", replyTo: "c@y.example" });
    expect(k1).toBe(k2);
  });

  it("is null with nothing to key on", () => {
    expect(deriveSpamTrapFanoutKey({ subject: "", fromAddress: "" })).toBeNull();
  });
});

describe("parseEmailAddress", () => {
  it("parses display-name and bare forms", () => {
    expect(parseEmailAddress("Mr X <X@Example.COM>")).toBe("x@example.com");
    expect(parseEmailAddress("x@example.com")).toBe("x@example.com");
    expect(parseEmailAddress("nobody")).toBeNull();
    expect(parseEmailAddress(null)).toBeNull();
  });
});

describe("extractActorIocs", () => {
  const base = { fromAddress: "Barrister <john@nash-yug.ru>", trapAddress: "support-fp01@averrow.ca" };

  it("keeps Reply-To only when its domain differs from From", () => {
    expect(extractActorIocs({ ...base, replyTo: "claims@payout-office.example", body: "" })?.reply_to)
      .toBe("claims@payout-office.example");
    expect(extractActorIocs({ ...base, replyTo: "john2@nash-yug.ru", body: "" })).toBeNull();
    expect(extractActorIocs({ ...base, replyTo: "x@averrow.ca", body: "" })).toBeNull();
  });

  it("collects other body addresses, excluding the trap, From and our domains", () => {
    const iocs = extractActorIocs({
      ...base, replyTo: null,
      body: "Contact barr.james@outlook.com or support-fp01@averrow.ca, john@nash-yug.ru, a@mail.averrow.com, abuse@lrxradar.com. Also BARR.JAMES@outlook.com.",
    });
    expect(iocs?.emails).toEqual(["barr.james@outlook.com"]);
  });

  it("extracts international phone numbers, normalised to +digits", () => {
    const iocs = extractActorIocs({
      ...base, replyTo: null,
      body: "Call +234 803 123 4567 or WhatsApp +44 (20) 7946-0958 now.",
    });
    expect(iocs?.phones).toEqual(["+2348031234567", "+442079460958"]);
  });

  it("does not take dates, amounts or bare numbers as phones", () => {
    expect(extractActorIocs({
      ...base, replyTo: null,
      body: "Dated 2026-12-01. Sum of $4,500,000.00 (USD 4500000). Ref 0803 123 4567. Code +12.",
    })).toBeNull();
  });

  it("extracts ETH, BTC (bech32 + legacy) and TRON wallets", () => {
    const eth = "0x52908400098527886E0F7030069857D2E4169EE7";
    const bech = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
    const legacy = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
    const tron = "TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL";
    const iocs = extractActorIocs({
      ...base, replyTo: null,
      body: `Send to ETH ${eth}\nBTC: ${bech} or ${legacy}\nUSDT TRC20 ${tron}`,
    });
    expect(iocs?.wallets.eth).toEqual([eth.toLowerCase()]);
    expect(iocs?.wallets.btc).toEqual([bech, legacy]);
    expect(iocs?.wallets.tron).toEqual([tron]);
  });

  it("does not read wallets out of URLs or plain words", () => {
    expect(extractActorIocs({
      ...base, replyTo: null,
      body: "See https://example.com/1BoatSLRHtKNngkdXEeobR76b53LETtpyT and 0x1234 and Thisisjustaverylongwordwithoutdigitsxx.",
    })).toBeNull();
  });

  it("caps list sizes", () => {
    const body = Array.from({ length: 30 }, (_, i) => `actor${i}@scam.example`).join(" ");
    const iocs = extractActorIocs({ ...base, replyTo: null, body });
    expect(iocs?.emails).toHaveLength(ACTOR_IOC_LIMITS.emails);
  });

  it("returns null when nothing is found", () => {
    expect(extractActorIocs({ ...base, replyTo: null, body: "Dear friend, I am a prince." })).toBeNull();
  });
});
