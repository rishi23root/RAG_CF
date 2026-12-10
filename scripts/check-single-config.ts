// Fails if any wrangler config exists besides the root wrangler.jsonc (NFR-ARCH-01).
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.cwd();
const SKIP = new Set(["node_modules", ".git", ".next", ".open-next", ".wrangler", "dist"]);
const found: string[] = [];

function walk(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name)) walk(join(dir, entry.name));
    } else if (/^wrangler\.(json|jsonc|toml)$/.test(entry.name)) {
      found.push(relative(root, join(dir, entry.name)));
    }
  }
}

walk(root);
const extra = found.filter((file) => file !== "wrangler.jsonc");
if (!found.includes("wrangler.jsonc")) {
  console.error("Missing root wrangler.jsonc.");
  process.exit(1);
}
if (extra.length > 0) {
  console.error(`Only the root wrangler.jsonc is allowed. Remove: ${extra.join(", ")}`);
  process.exit(1);
}
console.log("ok: single wrangler config (wrangler.jsonc)");
