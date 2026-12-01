/**
 * GitHub Actions OIDC verifier (lib/github-oidc.ts): the only credential the
 * off-platform app-store search endpoints accept. Fail closed on everything.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { verifyGithubOidcToken, bearerToken, parseJwks, resetJwksFailureCacheForTests } from "../src/lib/github-oidc";
import { fakeKv } from "./sqlite-d1-harness";
import { b64url, makeSigner, validClaims, type TestSigner } from "./helpers/github-oidc-signer";

let signer: TestSigner;
let other: TestSigner;

beforeAll(async () => {
  signer = await makeSigner("kid-good");
  other = await makeSigner("kid-good"); // same kid, different key
});

beforeEach(() => resetJwksFailureCacheForTests());

const deps = () => ({ fetchJwks: vi.fn(async () => signer.jwks), kv: fakeKv() });

describe("verifyGithubOidcToken", () => {
  it("accepts a genuine token (schedule and workflow_dispatch)", async () => {
    for (const event_name of ["schedule", "workflow_dispatch"]) {
      const r = await verifyGithubOidcToken(await signer.sign({ ...validClaims(), event_name }), deps());
      expect(r).toMatchObject({ ok: true });
    }
  });

  it("accepts aud as an array containing the audience; only job_workflow_ref present", async () => {
    const c = validClaims();
    delete c.workflow_ref;
    const r = await verifyGithubOidcToken(await signer.sign({ ...c, aud: ["x", "averrow-app-store-search"] }), deps());
    expect(r.ok).toBe(true);
  });

  const claimCases: Array<[string, Record<string, unknown>, 401 | 403]> = [
    ["wrong audience", { aud: "sts.amazonaws.com" }, 401],
    ["wrong issuer", { iss: "https://evil.example" }, 401],
    ["wrong repository", { repository: "someone/averrow" }, 403],
    ["wrong repository id", { repository_id: "1" }, 403],
    ["wrong owner", { repository_owner: "someone" }, 403],
    ["wrong owner id", { repository_owner_id: "2" }, 403],
    ["wrong ref", { ref: "refs/heads/feature" }, 403],
    ["PR ref", { ref: "refs/pull/1/merge" }, 403],
    ["wrong workflow", { workflow_ref: "cleerox-svg/averrow/.github/workflows/ci.yml@refs/heads/master", job_workflow_ref: "cleerox-svg/averrow/.github/workflows/ci.yml@refs/heads/master" }, 403],
    ["workflow ref with suffix", { workflow_ref: "cleerox-svg/averrow/.github/workflows/app-store-search.yml@refs/heads/master-x" }, 403],
    ["reusable caller mismatch", { job_workflow_ref: "other/repo/.github/workflows/app-store-search.yml@refs/heads/master" }, 403],
    ["event push", { event_name: "push" }, 403],
    ["event pull_request_target", { event_name: "pull_request_target" }, 403],
    ["expired", { exp: Math.floor(Date.now() / 1000) - 120 }, 401],
    ["missing exp", { exp: undefined }, 401],
    ["not yet valid", { nbf: Math.floor(Date.now() / 1000) + 600 }, 401],
    ["issued in the future", { iat: Math.floor(Date.now() / 1000) + 600 }, 401],
    ["lifetime over 15 min", { iat: Math.floor(Date.now() / 1000) - 10, exp: Math.floor(Date.now() / 1000) + 900 }, 401],
  ];
  for (const [name, patch, status] of claimCases) {
    it(`rejects ${name} (${status})`, async () => {
      const r = await verifyGithubOidcToken(await signer.sign({ ...validClaims(), ...patch }), deps());
      expect(r).toMatchObject({ ok: false, status });
    });
  }

  it("rejects missing workflow refs entirely", async () => {
    const c = validClaims();
    delete c.workflow_ref;
    delete c.job_workflow_ref;
    expect(await verifyGithubOidcToken(await signer.sign(c), deps())).toMatchObject({ ok: false, status: 403 });
  });

  it("accepts small clock skew on exp", async () => {
    const r = await verifyGithubOidcToken(
      await signer.sign({ ...validClaims(), exp: Math.floor(Date.now() / 1000) - 20 }), deps());
    expect(r.ok).toBe(true);
  });

  it("rejects a bad signature (other key, same kid)", async () => {
    const r = await verifyGithubOidcToken(await other.sign(validClaims()), deps());
    expect(r).toMatchObject({ ok: false, status: 401, reason: "bad signature" });
  });

  it("rejects a tampered payload", async () => {
    const [h, , s] = (await signer.sign(validClaims())).split(".");
    const forged = `${h}.${b64url(JSON.stringify({ ...validClaims(), repository: "x/y" }))}.${s}`;
    expect(await verifyGithubOidcToken(forged, deps())).toMatchObject({ ok: false, reason: "bad signature" });
  });

  it("rejects alg=none and HS256", async () => {
    const p = b64url(JSON.stringify(validClaims()));
    const none = `${b64url(JSON.stringify({ alg: "none", kid: "kid-good" }))}.${p}.`;
    expect(await verifyGithubOidcToken(none, deps())).toMatchObject({ ok: false, status: 401 });
    const noneSig = `${b64url(JSON.stringify({ alg: "none", kid: "kid-good" }))}.${p}.AAAA`;
    expect(await verifyGithubOidcToken(noneSig, deps())).toMatchObject({ ok: false, reason: "unsupported alg" });
    const hs = await signer.sign(validClaims(), { alg: "HS256" });
    expect(await verifyGithubOidcToken(hs, deps())).toMatchObject({ ok: false, reason: "unsupported alg" });
  });

  it("rejects garbage and oversize tokens", async () => {
    for (const t of ["", "a.b", "a.b.c.d", "@@.@@.@@", "x".repeat(9000)]) {
      expect(await verifyGithubOidcToken(t, deps())).toMatchObject({ ok: false, status: 401 });
    }
  });

  it("unknown kid → one refetch, then deny; JWKS outage → 503", async () => {
    const d = deps();
    const t = await signer.sign(validClaims(), { kid: "kid-unknown" });
    expect(await verifyGithubOidcToken(t, d)).toMatchObject({ ok: false, reason: "unknown kid" });
    expect(d.fetchJwks).toHaveBeenCalledTimes(1);

    const down = { kv: fakeKv(), fetchJwks: vi.fn(async () => { throw new Error("boom"); }) };
    expect(await verifyGithubOidcToken(await signer.sign(validClaims()), down)).toMatchObject({ ok: false, status: 503 });
  });

  it("negative-caches a failed JWKS fetch for 30s (no outbound fetch per junk request)", async () => {
    const kv = fakeKv();
    const fetchJwks = vi.fn(async () => { throw new Error("boom"); });
    const now = Date.now();
    const t = await signer.sign(validClaims());
    expect(await verifyGithubOidcToken(t, { kv, fetchJwks, nowMs: now })).toMatchObject({ status: 503 });
    expect(await verifyGithubOidcToken(t, { kv, fetchJwks, nowMs: now + 10_000 })).toMatchObject({ status: 503 });
    expect(fetchJwks).toHaveBeenCalledTimes(1);
    // A fresh isolate (memory stamp gone) still honours the KV stamp.
    resetJwksFailureCacheForTests();
    expect(await verifyGithubOidcToken(t, { kv, fetchJwks, nowMs: now + 20_000 })).toMatchObject({ status: 503 });
    expect(fetchJwks).toHaveBeenCalledTimes(1);
    // After the cooldown it tries again — and recovers.
    fetchJwks.mockImplementation(async () => signer.jwks as never);
    expect((await verifyGithubOidcToken(t, { kv, fetchJwks, nowMs: now + 31_000 })).ok).toBe(true);
    expect(fetchJwks).toHaveBeenCalledTimes(2);
  });

  it("caches the JWKS in KV; refetches a rotated key once the cache is >60s old", async () => {
    const kv = fakeKv();
    const fetchJwks = vi.fn(async () => signer.jwks);
    const now = Date.now();
    expect((await verifyGithubOidcToken(await signer.sign(validClaims()), { kv, fetchJwks, nowMs: now })).ok).toBe(true);
    expect((await verifyGithubOidcToken(await signer.sign(validClaims()), { kv, fetchJwks, nowMs: now + 1000 })).ok).toBe(true);
    expect(fetchJwks).toHaveBeenCalledTimes(1);

    // Rotation: a new kid appears upstream.
    const rotated = await makeSigner("kid-rotated");
    fetchJwks.mockImplementation(async () => ({ keys: [...signer.jwks.keys, ...rotated.jwks.keys] }));
    const t = await rotated.sign(validClaims());
    // Within 60s of the last fetch an unknown kid does not refetch (DoS guard).
    expect(await verifyGithubOidcToken(t, { kv, fetchJwks, nowMs: now + 30_000 })).toMatchObject({ ok: false, reason: "unknown kid" });
    expect(fetchJwks).toHaveBeenCalledTimes(1);
    expect((await verifyGithubOidcToken(t, { kv, fetchJwks, nowMs: now + 61_000 })).ok).toBe(true);
    expect(fetchJwks).toHaveBeenCalledTimes(2);
  });
});

describe("helpers", () => {
  it("bearerToken", () => {
    expect(bearerToken(null)).toBeNull();
    expect(bearerToken("Basic abc")).toBeNull();
    expect(bearerToken("Bearer abc.def.ghi")).toBe("abc.def.ghi");
  });
  it("parseJwks keeps only RSA signing keys", () => {
    expect(parseJwks({ keys: [
      { kty: "EC", kid: "a", x: "1", y: "2" },
      { kty: "RSA", kid: "b", n: "abc", e: "AQAB", alg: "RS512" },
      { kty: "RSA", kid: "c", n: "abc", e: "AQAB", use: "enc" },
      { kty: "RSA", kid: "d", n: "abc", e: "AQAB" },
    ] })).toEqual([{ kty: "RSA", kid: "d", n: "abc", e: "AQAB" }]);
    expect(parseJwks(null)).toEqual([]);
  });
});
