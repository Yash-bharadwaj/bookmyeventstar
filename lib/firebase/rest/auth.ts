// Firebase Auth admin operations over the Identity Toolkit REST API,
// replacing `firebase-admin/auth` (which cannot run on Workers).
//
// Error handling matters here: several routes branch on the Admin SDK's
// error codes (`auth/email-already-exists`, `auth/invalid-password`,
// `auth/user-not-found`), so Identity Toolkit's wire errors are translated
// back into those codes rather than surfaced raw.

import { getAccessToken, getProjectId, invalidateAccessToken } from "./credentials";
import { verifyIdToken, type DecodedIdToken } from "./verify-id-token";

const API_ROOT = "https://identitytoolkit.googleapis.com/v1";

/** Mirrors the Admin SDK's FirebaseAuthError shape (`err.code`). */
export class FirebaseAuthError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "FirebaseAuthError";
  }
}

// Identity Toolkit reports failures as a short SCREAMING_SNAKE token in the
// error message, sometimes with a human-readable suffix after " : ".
const ERROR_CODES: Record<string, [string, string]> = {
  EMAIL_EXISTS: ["auth/email-already-exists", "The email address is already in use by another account."],
  PHONE_NUMBER_EXISTS: ["auth/phone-number-already-exists", "The phone number is already in use by another account."],
  EMAIL_NOT_FOUND: ["auth/user-not-found", "There is no user record corresponding to the provided identifier."],
  USER_NOT_FOUND: ["auth/user-not-found", "There is no user record corresponding to the provided identifier."],
  WEAK_PASSWORD: ["auth/invalid-password", "The password must be a string with at least 6 characters."],
  INVALID_PASSWORD: ["auth/wrong-password", "The password is invalid."],
  INVALID_EMAIL: ["auth/invalid-email", "The email address is improperly formatted."],
  INVALID_PHONE_NUMBER: ["auth/invalid-phone-number", "The phone number is improperly formatted."],
  USER_DISABLED: ["auth/user-disabled", "The user account has been disabled."],
  TOO_MANY_ATTEMPTS_TRY_LATER: ["auth/too-many-requests", "Too many attempts. Try again later."],
  OPERATION_NOT_ALLOWED: ["auth/operation-not-allowed", "This sign-in provider is disabled."],
};

function toAuthError(rawMessage: string, httpStatus: number): FirebaseAuthError {
  const token = rawMessage.split(" : ")[0].trim();
  const mapped = ERROR_CODES[token];
  if (mapped) return new FirebaseAuthError(mapped[0], mapped[1]);
  return new FirebaseAuthError("auth/internal-error", `[firebase-auth ${httpStatus}] ${rawMessage}`);
}

async function call<T>(method: string, body: Record<string, unknown>, retrying = false): Promise<T> {
  const token = await getAccessToken();

  const res = await fetch(`${API_ROOT}/projects/${getProjectId()}/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (res.ok) return (await res.json()) as T;

  if (res.status === 401 && !retrying) {
    invalidateAccessToken();
    return call<T>(method, body, true);
  }

  const detail = await res.text().catch(() => "");
  let message = detail;
  try {
    const parsed = JSON.parse(detail) as { error?: { message?: string } };
    message = parsed.error?.message ?? detail;
  } catch {
    // Non-JSON body; keep the raw text.
  }
  throw toAuthError(message, res.status);
}

/** Subset of the Admin SDK's UserRecord that this app reads. */
export interface UserRecord {
  uid: string;
  email?: string;
  emailVerified: boolean;
  displayName?: string;
  phoneNumber?: string;
  disabled: boolean;
  customClaims?: Record<string, unknown>;
}

interface RestUser {
  localId: string;
  email?: string;
  emailVerified?: boolean;
  displayName?: string;
  phoneNumber?: string;
  disabled?: boolean;
  customAttributes?: string;
}

function toUserRecord(user: RestUser): UserRecord {
  let customClaims: Record<string, unknown> | undefined;
  if (user.customAttributes) {
    try {
      customClaims = JSON.parse(user.customAttributes) as Record<string, unknown>;
    } catch {
      customClaims = undefined;
    }
  }

  return {
    uid: user.localId,
    email: user.email,
    emailVerified: Boolean(user.emailVerified),
    displayName: user.displayName,
    phoneNumber: user.phoneNumber,
    disabled: Boolean(user.disabled),
    customClaims,
  };
}

export interface CreateRequest {
  uid?: string;
  email?: string;
  password?: string;
  displayName?: string;
  emailVerified?: boolean;
  phoneNumber?: string;
  disabled?: boolean;
}

export interface UpdateRequest {
  email?: string;
  password?: string;
  displayName?: string;
  emailVerified?: boolean;
  phoneNumber?: string;
  disabled?: boolean;
}

export class Auth {
  /**
   * Verifies a Firebase ID token and returns its claims.
   * Rejects for an invalid or expired token, as the Admin SDK does.
   */
  async verifyIdToken(token: string): Promise<DecodedIdToken> {
    return verifyIdToken(token);
  }

  async getUser(uid: string): Promise<UserRecord> {
    const { users } = await call<{ users?: RestUser[] }>("accounts:lookup", { localId: [uid] });
    if (!users?.length) {
      throw new FirebaseAuthError(
        "auth/user-not-found",
        "There is no user record corresponding to the provided identifier."
      );
    }
    return toUserRecord(users[0]);
  }

  async getUserByEmail(email: string): Promise<UserRecord> {
    const { users } = await call<{ users?: RestUser[] }>("accounts:lookup", { email: [email] });
    if (!users?.length) {
      throw new FirebaseAuthError(
        "auth/user-not-found",
        "There is no user record corresponding to the provided identifier."
      );
    }
    return toUserRecord(users[0]);
  }

  async createUser(properties: CreateRequest): Promise<UserRecord> {
    // The Admin SDK rejects short passwords client-side before calling the
    // API, and app code branches on that code, so check it here too.
    if (properties.password !== undefined && properties.password.length < 6) {
      throw new FirebaseAuthError(
        "auth/invalid-password",
        "The password must be a string with at least 6 characters."
      );
    }

    const created = await call<{ localId: string }>("accounts", {
      localId: properties.uid,
      email: properties.email,
      password: properties.password,
      displayName: properties.displayName,
      emailVerified: properties.emailVerified ?? false,
      phoneNumber: properties.phoneNumber,
      disabled: properties.disabled,
    });

    // The create response is a thin confirmation; read the record back so
    // callers get the same fully-populated UserRecord the SDK returned.
    return this.getUser(created.localId);
  }

  async updateUser(uid: string, properties: UpdateRequest): Promise<UserRecord> {
    if (properties.password !== undefined && properties.password.length < 6) {
      throw new FirebaseAuthError(
        "auth/invalid-password",
        "The password must be a string with at least 6 characters."
      );
    }

    await call<unknown>("accounts:update", {
      localId: uid,
      email: properties.email,
      password: properties.password,
      displayName: properties.displayName,
      emailVerified: properties.emailVerified,
      phoneNumber: properties.phoneNumber,
      // Identity Toolkit names this `disableUser`, not `disabled`.
      disableUser: properties.disabled,
    });

    return this.getUser(uid);
  }

  async deleteUser(uid: string): Promise<void> {
    await call<unknown>("accounts:delete", { localId: uid });
  }

  /**
   * Replaces the user's custom claims. Claims reach ID tokens on the next
   * token refresh, same as with the Admin SDK.
   */
  async setCustomUserClaims(uid: string, claims: Record<string, unknown> | null): Promise<void> {
    await call<unknown>("accounts:update", {
      localId: uid,
      // An empty object clears the attributes.
      customAttributes: JSON.stringify(claims ?? {}),
    });
  }
}
