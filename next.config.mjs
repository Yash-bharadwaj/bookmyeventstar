import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

/**
 * Absolute path to a package's *browser* build.
 *
 * Why this is needed: the Firebase JS SDK ships two builds. Its `node`
 * build talks to Firestore over gRPC, which means @grpc/grpc-js and
 * protobufjs — and protobufjs builds its decoders with `new Function()`.
 * Cloudflare Workers forbid runtime code generation, so that build throws
 * "EvalError: Code generation from strings disallowed" the moment it is
 * evaluated during SSR. The `browser` build uses WebChannel over fetch,
 * which is both eval-free and the right transport for a Workers runtime.
 *
 * Webpack cannot simply be told to prefer the "browser" condition: in an
 * exports map the *package's* key order decides which condition wins, and
 * every @firebase package lists "node" before "browser". Disabling the
 * "node" condition globally would change resolution for React and Next
 * themselves, so the browser entries are aliased explicitly instead.
 *
 * The path is read out of the package's own exports map rather than
 * hardcoded, so a Firebase upgrade that moves its build output does not
 * silently reintroduce the gRPC build.
 */
function browserBuild(pkg, subpath = ".") {
  const manifestPath = require.resolve(`${pkg}/package.json`);
  const manifest = require(manifestPath);
  const entry = manifest.exports?.[subpath];
  const target = entry?.browser?.import ?? entry?.browser ?? entry?.default;

  if (typeof target !== "string") {
    throw new Error(`[next.config] Could not resolve a browser build for ${pkg} (${subpath}). ` + "Check its exports map.");
  }
  return join(dirname(manifestPath), target);
}

const firebaseBrowserAliases = {
  // The umbrella package, as imported by app code.
  "firebase/app": browserBuild("firebase", "./app"),
  "firebase/auth": browserBuild("firebase", "./auth"),
  "firebase/firestore": browserBuild("firebase", "./firestore"),
  "firebase/storage": browserBuild("firebase", "./storage"),
  // The umbrella re-exports these, so they must be pinned too or
  // resolution falls straight back to the gRPC build one level down.
  "@firebase/app": browserBuild("@firebase/app"),
  "@firebase/auth": browserBuild("@firebase/auth"),
  "@firebase/firestore": browserBuild("@firebase/firestore"),
  "@firebase/storage": browserBuild("@firebase/storage"),
};

/** @type {import('next').NextConfig} */
const nextConfig = {
  // A stray package-lock.json in the home directory makes Next.js infer
  // ~ as the workspace root, which pulls unrelated files into the traced
  // output. The Worker bundle has a hard size limit, so pin it here.
  outputFileTracingRoot: import.meta.dirname,

  images: {
    remotePatterns: [
      { protocol: "https", hostname: "*.supabase.co" },
      { protocol: "https", hostname: "images.unsplash.com" },
      // getDownloadURL() from the Firebase Storage client SDK serves every
      // artist avatar/portfolio/document through this host regardless of
      // bucket name — required for next/image to be allowed to optimize
      // Firebase-Storage-hosted images instead of falling back to <img>.
      { protocol: "https", hostname: "firebasestorage.googleapis.com" },
    ],
  },

  // These were served by vercel.json, which Cloudflare does not read. They
  // are set here so they apply to Worker-rendered pages and API routes;
  // public/_headers repeats them for static assets, which are served from
  // the edge without invoking the Worker.
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
      {
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
    ];
  },

  webpack: (config, { isServer }) => {
    // Only the server bundle is redirected. The client bundle already picks
    // the browser build via the "browser" condition, and `next dev --turbo`
    // ignores this hook entirely — which is fine, because local dev runs on
    // Node where the gRPC build works.
    if (isServer) {
      config.resolve.alias = { ...config.resolve.alias, ...firebaseBrowserAliases };
    }
    return config;
  },
};

export default nextConfig;

// Gives `next dev` access to the Cloudflare bindings declared in
// wrangler.jsonc, so local development matches the deployed runtime. This is
// a no-op in production builds.
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";
initOpenNextCloudflareForDev();
