// Session-cookie handling for middleware.
//
// Verification itself lives in ./rest/verify-id-token, which is the single
// implementation shared with the server-side Auth client — a second copy of
// signature-checking code is exactly the kind of thing that drifts. That
// module imports only the narrow `jose` subpaths (JWS verify + remote
// JWKS), so the middleware bundle stays small; it deliberately does not
// touch ./rest/credentials, which would drag RSA signing into the edge
// bundle for no reason.
//
// Tradeoff vs. a real Firebase "session cookie" (which can live up to 14
// days): ID tokens expire in ~1 hour. The client refreshes and re-syncs the
// cookie automatically while the tab is open (see hooks/useUser.ts), but a
// hard navigation to a protected route after 1+ hour of being fully closed
// can bounce to /login even though the client SDK would have silently
// refreshed given the chance.

import { verifyIdToken } from "./rest/verify-id-token";

export const SESSION_COOKIE_NAME = "session";

export interface DecodedSession {
  uid: string;
  // `null` means the ID token doesn't carry a role claim yet — e.g. a
  // session cookie synced in the narrow window right after signup, before
  // Identity Platform's custom-claims propagation catches up with the
  // client's token refresh (see waitForRoleClaim in lib/firebase/auth-client.ts,
  // which retries specifically to avoid this). Previously this silently
  // defaulted to "client", which turned "role not known yet" into a
  // confident wrong answer — middleware would redirect a mismatched path to
  // `/client`, the Firestore-authoritative client layout would bounce them
  // back out, and middleware would send them right back to `/client`: an
  // infinite loop. Callers must treat `null` as "unresolved", not "client".
  role: string | null;
  email?: string;
}

export async function verifySessionToken(token: string): Promise<DecodedSession | null> {
  try {
    const payload = await verifyIdToken(token);
    return {
      uid: payload.uid,
      role: typeof payload.role === "string" ? payload.role : null,
      email: typeof payload.email === "string" ? payload.email : undefined,
    };
  } catch {
    return null;
  }
}
