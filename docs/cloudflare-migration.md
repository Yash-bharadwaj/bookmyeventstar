# Cloudflare migration runbook

This app now runs as a Cloudflare Worker via the OpenNext adapter, instead of
on Vercel. This document covers what changed, what you have to do in the
Cloudflare dashboard and at GoDaddy, and how to roll back.

---

## 1. You need the Workers **Paid** plan ($5/month)

This is not optional, for three separate reasons:

| Limit | Free | Paid | This app |
|---|---|---|---|
| CPU time per request | **10 ms** | 30 s (up to 5 min) | Server-rendering React needs far more than 10 ms |
| Worker size (gzipped) | **3 MiB** | 10 MiB | 3059 KiB — fits, but with only 13 KiB of headroom |
| Subrequests per request | **50** | 10,000 | The admin dashboard alone makes ~16 Firestore calls |

The 10 ms CPU ceiling is the decisive one: no server-rendered Next.js app
fits in it. The bundle currently squeaks under the free size limit, but with
13 KiB to spare — any dependency added would push it over.

---

## 2. Why the code had to change

### `firebase-admin` cannot run on Workers

Its Firestore client depends on `@google-cloud/firestore` → `google-gax` →
gRPC, which needs `node:http2` and native addons that workerd does not
provide and `nodejs_compat` does not polyfill.

It has been replaced by a REST client built on `fetch` + WebCrypto in
`lib/firebase/rest/`, which keeps the **same `adminDb` / `adminAuth` API**,
so none of the ~50 call sites changed:

- `lib/firebase/rest/credentials.ts` — signs a service-account JWT and
  exchanges it for an OAuth2 access token (cached per isolate).
- `lib/firebase/rest/firestore.ts` — `collection/doc/collectionGroup`,
  `get/set/update/delete/add`, `where/orderBy/limit/offset/select`,
  `count()`, and `WriteBatch`.
- `lib/firebase/rest/auth.ts` — `verifyIdToken`, `createUser`, `updateUser`,
  `deleteUser`, `setCustomUserClaims`, `getUserByEmail`, preserving the
  Admin SDK error codes (`auth/email-already-exists`, `auth/invalid-password`,
  `auth/user-not-found`) that the API routes branch on.

Not implemented, because nothing used them: transactions, `onSnapshot`,
query cursors, `listCollections`. They throw a clear error if ever called.

`firebase-admin` is still a **devDependency** — the seed/migration scripts in
`scripts/` run under Node, where it works fine. Nothing in `app/`, `lib/` or
`components/` may import it again.

### The build error you saw was caused by eager initialisation

```
FirebaseAppError: Service account object must contain a string "project_id" property.
```

The old `lib/firebase/admin.ts` called `initializeApp()` at module scope.
Next.js executes module scope at **build time** while collecting page data,
where no credentials exist. Everything in the new code reads configuration
lazily, inside the call that needs it. Keep it that way — Workers also
evaluate module scope before request bindings exist.

### Firebase client SDK is pinned to its browser build on the server

The Firebase JS SDK ships a `node` build that talks over gRPC and uses
protobufjs, which builds decoders with `new Function()`. Workers forbid
runtime code generation, so SSR crashed with
`EvalError: Code generation from strings disallowed`.

`next.config.mjs` aliases `firebase/*` and `@firebase/*` to their **browser**
builds (WebChannel over fetch) in the server bundle only. The paths are read
out of each package's own exports map, so a Firebase upgrade can't silently
reintroduce the gRPC build.

> Note: `next dev --turbo` ignores the `webpack` hook. That's fine — local
> dev runs on Node, where the gRPC build works. Only the production build
> targets Workers.

### Next.js 14 → 15.5.29 + React 19

The OpenNext adapter requires `next >=15.5.29`; Next.js 14 is end-of-life and
unsupported. Dynamic `params`/`searchParams` are now Promises (10 route files
updated via the official codemod).

### Other moves

- `vercel.json` headers → `next.config.mjs` `headers()` (Worker responses)
  plus `public/_headers` (edge-served static assets).
- `adminBucket` export deleted — it was declared but never used, and keeping
  it would have pulled in `@google-cloud/storage` for nothing. Browser
  uploads via `lib/firebase/storage-client.ts` are unaffected.

---

## 3. What you need to do

### 3.1 Cloudflare build settings

Your existing build is running plain `next build`, which produces a Next.js
server, not a Worker. Change it to:

- **Build command:** `npx opennextjs-cloudflare build`
- **Deploy command:** `npx wrangler deploy`

`.node-version` (pinned to 22) is committed — Wrangler requires Node ≥ 22.12.

### 3.2 Build-time variables — already handled, no action needed

`NEXT_PUBLIC_*` values are inlined into the client bundle at compile time, so
they must exist during the **build**, not at runtime. Supplying them only as
runtime variables fails the build while prerendering `/_not-found`:

```
FirebaseError: Firebase: Error (auth/invalid-api-key)
```

They are therefore committed in **`.env.production`** rather than configured
in the dashboard. That is safe and deliberate: these values are shipped to
every visitor inside the JavaScript bundle, and Firebase documents web API
keys as non-secret — access is governed by `firestore.rules` and
`storage.rules`, not by concealing the key. Committing them also makes the
build reproducible on any host instead of depending on dashboard state.

Verified by building with `.env.local` removed, so only `.env.production`
was present — the same situation as the build runner.

Do not put real secrets in that file; they go in 3.3.

### 3.3 Runtime secrets

Set once, from the project directory:

```bash
npx wrangler secret put FIREBASE_CLIENT_EMAIL
npx wrangler secret put FIREBASE_PRIVATE_KEY     # paste with literal \n, as in .env.local
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put EMAIL_VERIFICATION_SECRET
```

`FIREBASE_PROJECT_ID` is already a plain var in `wrangler.jsonc`. Never put
the others there — that file is committed.

### 3.4 Domain / DNS

1. Add `bookmyeventstar.com` as a site in Cloudflare; it will give you two
   nameservers.
2. At GoDaddy, replace the nameservers with those two. Propagation is
   usually minutes, up to 24h.
3. In the Worker's settings, add custom domains for `bookmyeventstar.com`
   and `www.bookmyeventstar.com`. Cloudflare creates the DNS records and
   issues certificates automatically.

Because the domain itself is unchanged, **no Firebase Console changes are
needed** — the authorised domains for Google sign-in still match.

### 3.5 Cut over

Deploy to the `*.workers.dev` URL first and click through login, an artist
profile, and an enquiry. Only then point the domain.

Note: the Vercel project has been deleted, so there is no rollback host —
`vercel.json` and `.vercel/` were removed with it. Until the domain resolves
to the Worker, the site is down, so verify on `*.workers.dev` and point DNS
promptly rather than leaving it half-migrated.

---

## 4. Local development

```bash
npm run dev        # Next dev server on Node, as before
npm run preview    # builds and runs the real Workers runtime locally
npm run deploy     # builds and deploys
```

`npm run preview` needs `.dev.vars` (gitignored). Copy `.dev.vars.example`
and fill in the same values as `.env.local`.

Wrangler requires Node ≥ 22.12. If your shell is on an older Node:

```bash
PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm run preview
```

---

## 5. Verification already done

Against the real Workers runtime (`wrangler dev`) and live Firestore:

- `/`, `/enquiry`, `/login`, `/register`, `/forgot-password`, `/robots.txt`,
  `/sitemap.xml`, `/opengraph-image` all render, no runtime errors.
- `/admin` correctly 307s to `/login?redirect=%2Fadmin` (middleware intact).
- Security headers present on rendered responses.
- A 30-check harness against live Firestore covering reads, `where(==)`,
  `where(in)`, `orderBy`, `select()`, `count()`, `collectionGroup`,
  `serverTimestamp()`, `increment()`, `Timestamp` round-trips, auto-ids,
  `WriteBatch`, subcollections, and Auth error-code mapping — all passing.

Not yet exercised: logged-in dashboards, file upload, and live email sending.
Those need a real session and should be checked on the `workers.dev` URL
before the domain is pointed.
