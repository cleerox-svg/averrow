import { describe, it, expect } from "vitest";
import {
  extractReceivedHeaders, extractSendingIp, extractHeloHostname, isPublicSendingIp,
  normalizeSpamSubject, deriveSpamTrapFanoutKey, extractActorIocs, parseEmailAddress,
  ACTOR_IOC_LIMITS, IOC_SCAN_MAX_CHARS, SPAM_TRAP_OWN_DOMAINS, isValidBech32BtcAddress,
  extractDecodedTextBody,
} from "../src/lib/spam-trap-intel";
import { WORKER_ROUTED_MAIL_DOMAINS } from "../src/honeypot";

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
  // L-d: pins the exact hop format the parser relies on (the one documented
  // in spam-trap-intel.ts): `from <helo> (<ip>)`, folded, then
  // `by cloudflare-email.net (cloudflare) id <id> for <trap>; <date>`.
  // If Cloudflare changes this format, this test is the one to update.
  it("reads the exact Cloudflare Email Routing hop format", () => {
    const raw = [
      "Received: from mail.nash-yug.ru (168.113.175.63)",
      "        by cloudflare-email.net (cloudflare) id fKBV9HH7Nydp",
      "        for <support-fp01@averrow.ca>; Mon, 01 Dec 2026 10:00:00 +0000",
      "From: a@nash-yug.ru", "", "x",
    ].join("\r\n");
    const received = extractReceivedHeaders(raw);
    expect(extractSendingIp(received)).toBe("168.113.175.63");
    expect(extractHeloHostname(received)).toBe("mail.nash-yug.ru");
    // Any drift in the shape is refused, not guessed at.
    expect(extractSendingIp(["from mail.nash-yug.ru 168.113.175.63 by cloudflare-email.net (cloudflare) id x; d"])).toBeNull();
    expect(extractSendingIp(["from (168.113.175.63) by cloudflare-email.net (cloudflare) id x; d"])).toBeNull();
  });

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

  // H1: the HELO token is sender-chosen; only the parenthesised connecting IP counts.
  it("ignores an IP-literal HELO and trusts only the connecting IP", () => {
    expect(extractSendingIp([
      "from [8.8.8.8] (168.113.175.63) by cloudflare-email.net (cloudflare) id x; d",
    ])).toBe("168.113.175.63");
    expect(extractSendingIp([
      "from host.example (host.example [45.33.32.156]) by cloudflare-email.net (cloudflare) id x; d",
    ])).toBeNull();
  });

  it("accepts IPv6 in the Cloudflare hop", () => {
    expect(extractSendingIp([
      "from host6.example (2a01:4f8:c17:1::1) by cloudflare-email.net (cloudflare) id x; d",
    ])).toBe("2a01:4f8:c17:1::1");
    expect(extractSendingIp([
      "from host6.example (IPv6:2606:4700::6810:84e5) by mx.cloudflare.net; d",
    ])).toBe("2606:4700::6810:84e5");
  });

  // H1: anchored `by` host — lookalikes are not our MX.
  it.each([
    "from x (45.33.32.156) by evil-cloudflare-email.net (x) id y; d",
    "from x (45.33.32.156) by mx.cloudflare.net.evil.tld (x) id y; d",
    "from x (45.33.32.156) by cloudflare-email.network; d",
  ])("does not treat %s as our MX", (hop) => {
    expect(extractSendingIp([hop])).toBeNull();
  });

  it("accepts a subdomain of Cloudflare's MX host", () => {
    expect(extractSendingIp(["from x (45.33.32.156) by mx1.cloudflare-email.net; d"])).toBe("45.33.32.156");
  });

  it("never returns loopback / private / reserved addresses", () => {
    for (const ip of ["127.0.0.1", "172.22.1.14", "10.0.0.5", "192.168.1.1", "100.64.0.1", "169.254.1.1", "::1", "fe80::1", "fd00::1"]) {
      expect(extractSendingIp([`from x (${ip}) by cloudflare-email.net (cloudflare) id y; d`])).toBeNull();
    }
  });

  // H1: without a Cloudflare hop every Received header is sender-written.
  it("returns null when there is no Cloudflare hop", () => {
    expect(extractSendingIp([
      "from [127.0.0.1] (localhost [127.0.0.1]) by internal; d",
      "from relay.example (93.184.216.34) by mx.other.example; d",
    ])).toBeNull();
    expect(extractSendingIp([])).toBeNull();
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
  it("returns null for an IP-literal HELO", () => {
    expect(extractHeloHostname(["from [8.8.8.8] (45.1.2.3) by cloudflare-email.net; d"])).toBeNull();
  });
  it("returns null without a Cloudflare hop", () => {
    expect(extractHeloHostname(["from helo.example (45.1.2.3) by mx.other.example; d"])).toBeNull();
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
    expect(normalizeSpamSubject("For support-fp01@averrow.ca: fund", "support-fp01@averrow.ca")).toBe("for : fund");
  });

  // M3: a plain-word local part is never cut out of other words.
  it("does not strip a plain-word local part (info@) from the subject", () => {
    expect(normalizeSpamSubject("Your account information", "info@averrow.ca")).toBe("your account information");
    expect(normalizeSpamSubject("Info: update", "info@averrow.ca")).toBe("info: update");
  });

  it("strips a generated local part only as a whole word", () => {
    expect(normalizeSpamSubject("hp20 itops-hp20x itops-hp20", "itops-hp20@averrow.ca")).toBe("hp20 itops-hp20x");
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

  // L3
  it("is null for an empty subject from freemail without Reply-To", () => {
    expect(deriveSpamTrapFanoutKey({ subject: "", fromAddress: "x@gmail.com" })).toBeNull();
    expect(deriveSpamTrapFanoutKey({ subject: "", fromAddress: "x@gmail.com", replyTo: "y@scam.example" })).not.toBeNull();
    expect(deriveSpamTrapFanoutKey({ subject: "", fromAddress: "x@corp.example" })).not.toBeNull();
  });

  // L2: live captures key on the stored (500-char) subject.
  it("keys on the first 500 characters of the subject", () => {
    const long = "a".repeat(500);
    expect(deriveSpamTrapFanoutKey({ subject: `${long}TAIL`, fromAddress: "a@x.example" }))
      .toBe(deriveSpamTrapFanoutKey({ subject: long, fromAddress: "a@x.example" }));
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

  it("keeps Reply-To only when its domain differs from From", async () => {
    expect((await extractActorIocs({ ...base, replyTo: "claims@payout-office.example", body: "" }))?.reply_to)
      .toBe("claims@payout-office.example");
    expect(await extractActorIocs({ ...base, replyTo: "john2@nash-yug.ru", body: "" })).toBeNull();
    expect(await extractActorIocs({ ...base, replyTo: "x@averrow.ca", body: "" })).toBeNull();
  });

  it("collects other body addresses, excluding the trap, From and our domains", async () => {
    const iocs = await extractActorIocs({
      ...base, replyTo: null,
      body: "Contact barr.james@outlook.com or support-fp01@averrow.ca, john@nash-yug.ru, a@mail.averrow.com, abuse@lrxradar.com, x@trustradar.ca. Also BARR.JAMES@outlook.com.",
    });
    expect(iocs?.emails).toEqual(["barr.james@outlook.com"]);
  });

  // L4
  it("derives our own domains from the Worker-routed list plus averrow.com", () => {
    expect([...SPAM_TRAP_OWN_DOMAINS].sort()).toEqual([...WORKER_ROUTED_MAIL_DOMAINS, "averrow.com"].sort());
  });

  it("extracts international phone numbers, normalised to +digits", async () => {
    const iocs = await extractActorIocs({
      ...base, replyTo: null,
      body: "Call +234 803 123 4567 or WhatsApp +44 (20) 7946-0958 now.",
    });
    expect(iocs?.phones).toEqual(["+2348031234567", "+442079460958"]);
  });

  it("does not take dates, amounts or bare numbers as phones", async () => {
    expect(await extractActorIocs({
      ...base, replyTo: null,
      body: "Dated 2026-12-01. Sum of $4,500,000.00 (USD 4500000). Ref 0803 123 4567. Code +12. Over +1234567890123456789.",
    })).toBeNull();
  });

  // B3: a trailing " - 24/7" is not glued onto the number.
  it("does not swallow text after a phone number", async () => {
    const iocs = await extractActorIocs({ ...base, replyTo: null, body: "Call +234 803 123 4567 - 24/7 support" });
    expect(iocs?.phones).toEqual(["+2348031234567"]);
  });

  // M-1: a short trailing group before "/…" or a word is not part of the number.
  it.each([
    ["Call +234 803 123 4567 24/7", "+2348031234567"],
    ["Call +44 7700 900123 24 hours a day", "+447700900123"],
    ["Tel: +33 1 23 45 67 89.", "+33123456789"],
    ["Call +1 (555) 123-4567 now", "+15551234567"],
    ["Call +234 803 123 4567 - 24/7", "+2348031234567"],
    ["Call +33 1 23 45 67 89 call me", "+33123456789"],
  ])("phone in %j", async (body, phone) => {
    const iocs = await extractActorIocs({ ...base, replyTo: null, body });
    expect(iocs?.phones).toEqual([phone]);
  });

  // B3: a '+' inside a token is not a phone.
  it("ignores a '+' preceded by a word character", async () => {
    expect(await extractActorIocs({ ...base, replyTo: null, body: "token abc+123456789012 here" })).toBeNull();
  });

  // L1: linear phone scan on crafted input.
  it("scans a crafted 100 KB phone-like input quickly", async () => {
    const body = "+1 ".repeat(35_000);
    const t0 = performance.now();
    await extractActorIocs({ ...base, replyTo: null, body });
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it("extracts ETH, BTC (bech32 + legacy) and TRON wallets", async () => {
    const eth = "0x52908400098527886E0F7030069857D2E4169EE7";
    const bech = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
    const taproot = "bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297";
    const legacy = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
    const p2sh = "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy";
    const tron = "TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL";
    const iocs = await extractActorIocs({
      ...base, replyTo: null,
      body: `Send to ETH ${eth}\nBTC: ${bech} or ${taproot} or ${legacy} or ${p2sh}\nUSDT TRC20 ${tron}`,
    });
    expect(iocs?.wallets.eth).toEqual([eth.toLowerCase()]);
    expect(iocs?.wallets.btc).toEqual([bech, taproot, legacy, p2sh]);
    expect(iocs?.wallets.tron).toEqual([tron]);
  });

  // H2: checksums reject address-shaped strings.
  it("rejects wallet-shaped strings with a bad checksum", async () => {
    expect(await extractActorIocs({
      ...base, replyTo: null,
      body: "BTC 1BoatSLRHtKNngkdXEeobR76b53LETtpyU bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdx TRON TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeM",
    })).toBeNull();
    expect(isValidBech32BtcAddress("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq")).toBe(true);
    expect(isValidBech32BtcAddress("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdx")).toBe(false);
  });

  // L-c: bech32 is case-insensitive (all upper case is valid, e.g. in QR text).
  it("extracts an upper-case bech32 address", async () => {
    const iocs = await extractActorIocs({
      ...base, replyTo: null, body: "Send to BC1QAR0SRRR7XFKVY5L643LYDNW9RE59GTZZWF5MDQ today",
    });
    expect(iocs?.wallets.btc).toEqual(["bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq"]);
  });

  // L-2: upper- and lower-case spellings of one bech32 address dedupe.
  it("dedupes a bech32 address across case", async () => {
    const iocs = await extractActorIocs({
      ...base, replyTo: null,
      body: "BC1QAR0SRRR7XFKVY5L643LYDNW9RE59GTZZWF5MDQ or bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq",
    });
    expect(iocs?.wallets.btc).toEqual(["bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq"]);
  });

  // H2: random base64 never yields wallets (the review saw fakes in 120/200).
  it("finds no wallets in random base64 text", async () => {
    let fakes = 0;
    for (let run = 0; run < 200; run++) {
      const bytes = new Uint8Array(3_000);
      crypto.getRandomValues(bytes);
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      const b64 = btoa(bin);
      // As one block, and as short lines that escape the base64-line filter.
      for (const body of [b64.match(/.{1,76}/g)!.join("\n"), b64.match(/.{1,40}/g)!.join(" ")]) {
        const iocs = await extractActorIocs({ ...base, replyTo: null, body });
        if (iocs && (iocs.wallets.btc.length || iocs.wallets.tron.length || iocs.wallets.eth.length)) fakes++;
      }
    }
    expect(fakes).toBe(0);
  });

  it("does not read wallets out of URLs or plain words", async () => {
    expect(await extractActorIocs({
      ...base, replyTo: null,
      body: "See https://example.com/1BoatSLRHtKNngkdXEeobR76b53LETtpyT and 0x1234 and Thisisjustaverylongwordwithoutdigitsxx.",
    })).toBeNull();
  });

  it("caps list sizes", async () => {
    const body = Array.from({ length: 30 }, (_, i) => `actor${i}@scam.example`).join(" ");
    const iocs = await extractActorIocs({ ...base, replyTo: null, body });
    expect(iocs?.emails).toHaveLength(ACTOR_IOC_LIMITS.emails);
  });

  it("only scans the first IOC_SCAN_MAX_CHARS characters", async () => {
    const body = `${" ".repeat(IOC_SCAN_MAX_CHARS)} late@scam.example`;
    expect(await extractActorIocs({ ...base, replyTo: null, body })).toBeNull();
  });

  it("returns null when nothing is found", async () => {
    expect(await extractActorIocs({ ...base, replyTo: null, body: "Dear friend, I am a prince." })).toBeNull();
  });
});

describe("extractDecodedTextBody", () => {
  const b64 = (s: string): string => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

  // H2: a single-part base64 text body is decoded before scanning.
  it("decodes a single-part base64 text body", () => {
    const raw = [
      "From: a@b.example", "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64", "", b64("Pay to bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq — merci"),
    ].join("\r\n");
    expect(extractDecodedTextBody(raw)).toBe("Pay to bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq — merci");
  });

  // H2: attachment-only multipart yields no text (was the raw base64 body).
  it("skips non-text and attachment parts, walking nested multiparts", () => {
    const raw = [
      "Content-Type: multipart/mixed; boundary=\"OUT\"", "",
      "--OUT",
      "Content-Type: multipart/alternative; boundary=IN", "",
      "--IN", "Content-Type: text/plain", "Content-Transfer-Encoding: quoted-printable", "",
      "Call +44 20 7946 0958 =E2=80=94 now=",
      "!",
      "--IN", "Content-Type: text/html", "", "<p>hi</p>",
      "--IN--",
      "--OUT",
      "Content-Type: application/pdf", "Content-Transfer-Encoding: base64", "",
      "JVBERi0xLjQKJcfsj6IKNSAwIG9iago8PC9MZW5ndGggNiAwIFIvRmlsdGVyIC9GbGF0ZURlY29kZT4+",
      "--OUT",
      "Content-Type: text/plain", "Content-Disposition: attachment; filename=x.txt", "", "1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
      "--OUT--",
    ].join("\r\n");
    const text = extractDecodedTextBody(raw);
    expect(text).toContain("Call +44 20 7946 0958 — now!");
    expect(text).toContain("<p>hi</p>");
    expect(text).not.toContain("JVBERi0");
    expect(text).not.toContain("1BoatSLR");
  });

  it("returns nothing for an attachment-only message", () => {
    const raw = [
      "Content-Type: multipart/mixed; boundary=B", "",
      "--B", "Content-Type: application/octet-stream", "Content-Transfer-Encoding: base64", "",
      "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=",
      "--B--",
    ].join("\n");
    expect(extractDecodedTextBody(raw)).toBe("");
  });

  // B1: a huge quoted-printable part must not burn seconds of CPU.
  it("decodes a 5 MB quoted-printable part quickly (raw and =XX non-ASCII)", () => {
    for (const unit of ["é", "=C3=A9"]) {
      const raw = [
        "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "",
        unit.repeat(Math.ceil(5_000_000 / unit.length)),
      ].join("\r\n");
      const t0 = performance.now();
      const text = extractDecodedTextBody(raw);
      expect(performance.now() - t0).toBeLessThan(200);
      expect(text.length).toBeLessThanOrEqual(IOC_SCAN_MAX_CHARS);
      expect(text.startsWith("ééé")).toBe(true);
    }
  });

  it("decodes a 5 MB base64 part quickly", () => {
    const raw = [
      "Content-Type: text/plain", "Content-Transfer-Encoding: base64", "",
      ...Array.from({ length: 70_000 }, () => b64("hello world, pay me now. ".repeat(2)).slice(0, 72)),
    ].join("\r\n");
    const t0 = performance.now();
    const text = extractDecodedTextBody(raw);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(text.length).toBeLessThanOrEqual(IOC_SCAN_MAX_CHARS);
  });

  it("stops walking once enough text is collected, and caps the part count", () => {
    const part = ["--B", "Content-Type: text/plain", "", "x".repeat(1000)].join("\r\n");
    const raw = ["Content-Type: multipart/mixed; boundary=B", "", ...Array.from({ length: 5000 }, () => part), "--B--"].join("\r\n");
    const t0 = performance.now();
    const text = extractDecodedTextBody(raw);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(text.length).toBeLessThanOrEqual(IOC_SCAN_MAX_CHARS);
  });

  // L-3: nested multiparts don't copy the whole part per level.
  it("walks a deeply nested 5 MB message quickly", () => {
    const lines: string[] = ["Content-Type: multipart/mixed; boundary=L0", ""];
    for (let d = 1; d <= 4; d++) lines.push(`--L${d - 1}`, `Content-Type: multipart/mixed; boundary=L${d}`, "");
    lines.push("--L4", "Content-Type: text/plain", "", "call +44 20 7946 0958 " + "x".repeat(5_000_000));
    const t0 = performance.now();
    const text = extractDecodedTextBody(lines.join("\r\n"));
    expect(performance.now() - t0).toBeLessThan(200);
    expect(text.startsWith("call +44 20 7946 0958")).toBe(true);
  });

  it("keeps multi-byte characters split by a soft line break", () => {
    const raw = ["Content-Transfer-Encoding: quoted-printable", "", "caf=C3=", "=A9 ok"].join("\r\n");
    expect(extractDecodedTextBody(raw)).toBe("café ok");
  });

  it("returns a plain body as-is", () => {
    expect(extractDecodedTextBody("Subject: x\n\nhello there")).toBe("hello there");
  });
});
