/**
 * Test-only GitHub Actions OIDC token minting: a locally generated RSA key,
 * its JWKS, and a signer that produces tokens the verifier in
 * src/lib/github-oidc.ts accepts by default (app-store search workflow).
 */
import { APP_STORE_SEARCH_OIDC, GITHUB_OIDC_ISSUER } from "../../src/lib/github-oidc";

const enc = new TextEncoder();

export function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface TestSigner {
  kid: string;
  jwks: { keys: Array<Record<string, unknown>> };
  sign(claims: Record<string, unknown>, header?: Record<string, unknown>): Promise<string>;
}

export async function makeSigner(kid = "test-kid-1"): Promise<TestSigner> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pub = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return {
    kid,
    jwks: { keys: [{ kty: "RSA", kid, n: pub.n, e: pub.e, alg: "RS256", use: "sig" }] },
    async sign(claims, header = {}) {
      const h = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid, ...header }));
      const p = b64url(JSON.stringify(claims));
      const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, enc.encode(`${h}.${p}`));
      return `${h}.${p}.${b64url(new Uint8Array(sig))}`;
    },
  };
}

/** Claims of a genuine scheduled run of the app-store-search workflow on master. */
export function validClaims(nowS = Math.floor(Date.now() / 1000)): Record<string, unknown> {
  return {
    iss: GITHUB_OIDC_ISSUER,
    aud: APP_STORE_SEARCH_OIDC.audience,
    sub: "repo:cleerox-svg/averrow:ref:refs/heads/master",
    iat: nowS - 10,
    nbf: nowS - 10,
    exp: nowS + 290,
    repository: APP_STORE_SEARCH_OIDC.repository,
    repository_id: APP_STORE_SEARCH_OIDC.repositoryId,
    repository_owner: APP_STORE_SEARCH_OIDC.repositoryOwner,
    repository_owner_id: APP_STORE_SEARCH_OIDC.repositoryOwnerId,
    ref: APP_STORE_SEARCH_OIDC.ref,
    workflow_ref: APP_STORE_SEARCH_OIDC.workflowRef,
    job_workflow_ref: APP_STORE_SEARCH_OIDC.workflowRef,
    event_name: "schedule",
  };
}
