import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// No incremental cache override is configured on purpose. This app has no
// ISR and no cached data APIs: there are no `revalidate` exports, no
// generateStaticParams, no unstable_cache/revalidateTag/revalidatePath
// calls, and every dashboard route is per-user and dynamic. Adding the R2
// incremental cache from the OpenNext starter would mean provisioning and
// paying for a bucket that nothing would ever write to.
//
// If ISR or `unstable_cache` is introduced later, add:
//   import { r2IncrementalCache } from "@opennextjs/cloudflare/overrides/incremental-cache/r2-incremental-cache";
//   export default defineCloudflareConfig({ incrementalCache: r2IncrementalCache });
// and bind an R2 bucket as NEXT_INC_CACHE_R2_BUCKET in wrangler.jsonc.
export default defineCloudflareConfig();
