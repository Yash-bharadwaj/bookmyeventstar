// Server-side Firebase access.
//
// This used to be a thin wrapper around the `firebase-admin` SDK. That SDK
// cannot run on Cloudflare Workers: its Firestore client reaches
// @google-cloud/firestore -> google-gax -> gRPC, which needs node:http2 and
// native addons workerd does not provide. It is replaced by a REST client
// (see ./rest) implemented with fetch and WebCrypto, exposing the same
// `adminDb` / `adminAuth` surface so call sites did not have to change.
//
// `firebase-admin` is still a devDependency because the one-off seed and
// migration scripts under scripts/ run under Node, where it works fine.
// Nothing under app/, lib/ or components/ may import it.
//
// Note there is no `adminBucket` export anymore: it was declared here but
// never used anywhere in the app, and keeping it would have pulled in
// @google-cloud/storage for nothing. File uploads go through the Firebase
// Storage *client* SDK in the browser (lib/firebase/storage-client.ts),
// which is unaffected by any of this.

import { Auth } from "./rest/auth";
import { Firestore } from "./rest/firestore";

// Both constructors are side-effect free: every credential and project-id
// lookup happens lazily inside the call that needs it. That is deliberate.
// Workers evaluate module top-level code before request bindings exist, and
// OpenNext populates process.env per request, so reading configuration at
// import time (as the old initializeApp() call here did) would see nothing.
export const adminAuth = new Auth();
export const adminDb = new Firestore();

// Re-exported so call sites can import these from one place instead of
// from "firebase-admin/firestore".
export { FieldValue, Timestamp } from "./rest/values";
export type {
  DocumentData,
  DocumentSnapshot,
  QueryDocumentSnapshot,
  QuerySnapshot,
  WhereFilterOp,
} from "./rest/firestore";
export type { DecodedIdToken } from "./rest/verify-id-token";
export type { UserRecord } from "./rest/auth";
