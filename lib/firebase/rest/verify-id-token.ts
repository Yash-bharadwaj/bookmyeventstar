// Firebase ID token verification, the single implementation used by both
// the middleware session check and the server-side Auth client.
//
// Only the narrow `jose` subpaths are imported: the package root also pulls
// in JWE encrypt/decrypt and its CompressionStream code, which the Edge
// bundler warns about, and only JWS signature verification is needed here.
import { jwtVerify } from "jose/jwt/verify";
import { createRemoteJWKSet } from "jose/jwks/remote";

// Google's public keys for Firebase ID tokens. createRemoteJWKSet caches
// the key set and honours its Cache-Control, so this is one fetch per
// isolate rather than one per verification.
const JWKS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com")
);

/**
 * The claims carried by a Firebase ID token. Mirrors the Admin SDK's
 * DecodedIdToken closely enough for this app: `uid` is the alias for `sub`,
 * and custom claims (notably `role`) appear alongside the standard ones.
 */
export interface DecodedIdToken {
  uid: string;
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  phone_number?: string;
  picture?: string;
  auth_time?: number;
  role?: string;
  [claim: string]: any;
}

function projectId(): string {
  const id = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? process.env.FIREBASE_PROJECT_ID;
  if (!id) throw new Error("[firebase] NEXT_PUBLIC_FIREBASE_PROJECT_ID is not set");
  return id;
}

/**
 * Verifies a Firebase ID token's signature, issuer and audience.
 * Throws if the token is invalid or expired, matching `adminAuth.verifyIdToken`.
 */
export async function verifyIdToken(token: string): Promise<DecodedIdToken> {
  const id = projectId();

  const { payload } = await jwtVerify(token, JWKS, {
    issuer: `https://securetoken.google.com/${id}`,
    audience: id,
  });

  if (typeof payload.sub !== "string" || !payload.sub) {
    throw new Error("[firebase] ID token has no subject");
  }

  return { ...payload, sub: payload.sub, uid: payload.sub } as DecodedIdToken;
}
