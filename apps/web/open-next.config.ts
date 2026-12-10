import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// No incremental cache, tag cache or queue: the app keeps no caches of derived content.
export default defineCloudflareConfig({});
