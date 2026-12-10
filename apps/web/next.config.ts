import type { NextConfig } from "next";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";

const nextConfig: NextConfig = {
  // `pnpm dev:ui` only: forward /api to the Worker started by `pnpm dev` (wrangler dev, port 8787).
  async rewrites() {
    if (process.env.NODE_ENV !== "development") return [];
    return [{ source: "/api/:path*", destination: "http://localhost:8787/api/:path*" }];
  },
};

export default nextConfig;

// Bindings for `next dev` only; a production build must not need Cloudflare credentials.
if (process.env.NODE_ENV === "development") void initOpenNextCloudflareForDev();
