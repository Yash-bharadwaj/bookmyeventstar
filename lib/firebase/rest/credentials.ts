// Service-account credentials + OAuth2 access tokens, implemented with
// `fetch` and WebCrypto only.
//
// Why this exists: the `firebase-admin` SDK cannot run on Cloudflare
// Workers. Its Firestore client depends on `@google-cloud/firestore` ->
// `google-gax` -> gRPC, which needs `node:http2` and native addons that
// workerd does not provide (and that `nodejs_compat` does not polyfill).
// So the Admin SDK is replaced by direct calls to Google's REST APIs,
// authenticated with a service-account JWT exchanged for an access token
// exactly as the SDK does internally.
//
// Everything here is lazy. Workers run module top-level code in a context
// where bindings/env are not necessarily available yet, and OpenNext
// populates `process.env` per request — so reading config at import time
// would observe empty values. The old lib/firebase/admin.ts called
// initializeApp() at module scope; that pattern must not come back.

import { SignJWT } from "jose/jwt/sign";
import { importPKCS8 } from "jose/key/import";

const TOKEN_URI = "https://oauth2.googleapis.com/token";

// The subset of the Admin SDK's scopes this app actually needs:
// Firestore reads/writes, and the Identity Toolkit user-management calls.
const SCOPES = [
  "https://www.googleapis.com/auth/datastore",
  "https://www.googleapis.com/auth/identitytoolkit",
  "https://www.googleapis.com/auth/firebase",
].join(" ");

export interface ServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `[firebase] Missing required environment variable ${name}. ` +
        `On Cloudflare set it with \`wrangler secret put ${name}\`.`
    );
  }
  return value;
}

export function getServiceAccount(): ServiceAccount {
  return {
    projectId: requireEnv("FIREBASE_PROJECT_ID"),
    clientEmail: requireEnv("FIREBASE_CLIENT_EMAIL"),
    // Secrets are stored with literal "\n" two-character sequences rather
    // than real newlines (both Vercel and Wrangler store single-line
    // values), so PKCS#8 parsing needs them expanded first.
    privateKey: requireEnv("FIREBASE_PRIVATE_KEY").replace(/\\n/g, "\n"),
  };
}

/** The Firebase/GCP project id, used to build every REST URL. */
export function getProjectId(): string {
  return (
    process.env.FIREBASE_PROJECT_ID ??
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ??
    requireEnv("FIREBASE_PROJECT_ID")
  );
}

interface CachedToken {
  token: string;
  /** Epoch ms at which the token stops being valid. */
  expiresAt: number;
}

// Cached per isolate. Access tokens last an hour, so this saves two
// round-trips (sign + exchange) on all but the first request an isolate
// serves. `inflight` collapses the stampede when several concurrent
// requests find the cache cold at the same moment.
let cached: CachedToken | null = null;
let inflight: Promise<string> | null = null;

async function mintAccessToken(): Promise<string> {
  const { clientEmail, privateKey } = getServiceAccount();

  const key = await importPKCS8(privateKey, "RS256");
  const now = Math.floor(Date.now() / 1000);

  const assertion = await new SignJWT({ scope: SCOPES })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(clientEmail)
    .setSubject(clientEmail)
    .setAudience(TOKEN_URI)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(key);

  const res = await fetch(TOKEN_URI, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`[firebase] Access token request failed (${res.status}): ${detail}`);
  }

  const body = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!body.access_token) {
    throw new Error("[firebase] Access token response contained no access_token");
  }

  cached = {
    token: body.access_token,
    expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
  };
  return cached.token;
}

export async function getAccessToken(): Promise<string> {
  // 60s of slack so a token can't expire in flight between this check and
  // the API call that uses it.
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  if (inflight) return inflight;

  inflight = mintAccessToken().finally(() => {
    inflight = null;
  });
  return inflight;
}

/** Drops the cached token. Used when an API call reports it was rejected. */
export function invalidateAccessToken(): void {
  cached = null;
}
