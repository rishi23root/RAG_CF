import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The private R2 bucket must stay private (NFR-14, NFR-15, ADR-026 (f)): no r2.dev URL, no custom domain, and no
// script that turns public access on. Checked against the config and the scripts as text, so a change fails here.
// The live check (`wrangler r2 bucket dev-url get`) needs credentials and runs at deploy time, not here.

const REPO = path.resolve(import.meta.dirname, "../../../..");
const WRANGLER = path.join(REPO, "wrangler.jsonc");
const SCRIPTS = path.join(REPO, "scripts");
const BUCKET = "docchat-files";
const ALLOWED_BUCKET_KEYS = new Set(["binding", "bucket_name", "preview_bucket_name", "jurisdiction"]);
const PUBLIC_ACCESS_MARKERS = ["dev-url enable", "bucket domain add", "r2.dev"];

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === "node_modules") return [];
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? listFiles(full) : [full];
  });
}

describe("R2 bucket privacy", () => {
  const wrangler = readFileSync(WRANGLER, "utf8");

  it("declares every r2_buckets entry with only binding, bucket_name and optional keys", () => {
    // The top-level config and the dev environment both declare the bucket; each entry must match.
    const arrays = [...wrangler.matchAll(/"r2_buckets"\s*:\s*\[([^\]]*)\]/g)].map((m) => m[1] ?? "");
    expect(arrays.length).toBeGreaterThan(0);
    const entries = arrays.flatMap((body) => [...body.matchAll(/\{[^{}]*\}/g)].map((m) => m[0]));
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      const keys = [...entry.matchAll(/"([A-Za-z_]+)"\s*:/g)].map((m) => m[1] ?? "");
      expect(keys).toEqual(expect.arrayContaining(["binding", "bucket_name"]));
      for (const key of keys) expect(ALLOWED_BUCKET_KEYS.has(key), `unexpected r2 key ${key}`).toBe(true);
      expect(entry).toContain(`"bucket_name": "${BUCKET}"`);
    }
  });

  it("has no r2.dev URL and no route or custom domain that names the bucket", () => {
    expect(wrangler).not.toContain("r2.dev");
    const routeLines = wrangler.split("\n").filter((line) => /route|custom_domain|pattern/i.test(line));
    for (const line of routeLines) expect(line).not.toContain(BUCKET);
  });

  it("has no script under scripts/ that enables public access", () => {
    const offenders = listFiles(SCRIPTS)
      .filter((file) => PUBLIC_ACCESS_MARKERS.some((marker) => readFileSync(file, "utf8").includes(marker)))
      .map((file) => path.relative(REPO, file));
    expect(offenders).toEqual([]);
  });
});
