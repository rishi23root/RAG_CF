import type { NextConfig } from "next";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";

const nextConfig: NextConfig = {
  // `pnpm dev:ui` only: forward /api to the Worker started by `pnpm dev` (wrangler dev, port 8787).
  async rewrites() {
    if (process.env.NODE_ENV !== "development") return [];
    return [{ source: "/api/:path*", destination: "http://localhost:8787/api/:path*" }];
  },
  // Stop `next dev` from writing apps/web/AGENTS.md into the tree. agentUpgrade is the setting
  // that writes it; agentRules only manages the agent-rules block inside it.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

// Bindings for `next dev` only; a production build must not need Cloudflare credentials.
// Local bindings only: Next never calls AI or Vectorize (/api goes to the Worker).
// Awaited so no request runs before the context exists; an unawaited init let a early request
// build a second context with remote bindings, which fails without a token.
export default async function config(): Promise<NextConfig> {
  if (process.env.NODE_ENV === "development") {
    await initOpenNextCloudflareForDev({ remoteBindings: false });
  }
  return nextConfig;
}
