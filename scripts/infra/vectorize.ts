// Vectorize indexes and their metadata indexes, which wrangler does not create from the config.
// Existing resources are never changed: a wrong shape is reported for a person to resolve.
import { z } from "zod";
import { wrangler, type Runner } from "./run";

const INDEXES = ["docchat-chunks", "docchat-chunks-dev"];
const DIMENSIONS = 1024;
const METRIC = "cosine";
const PROPERTIES = ["version_id", "document_id", "kind"];
const POLL_MS = 2000;
const POLL_TRIES = 30;

export type Row = { resource: string; status: "exists" | "created" };

const indexList = z.array(
  z.object({ name: z.string(), config: z.object({ dimensions: z.number(), metric: z.string() }) }),
);
const metadataList = z.array(z.object({ propertyName: z.string(), indexType: z.string() }));

type Deps = { run: Runner; sleep: (ms: number) => Promise<unknown> };

export async function provisionVectorize({ run, sleep }: Deps): Promise<Row[]> {
  const indexes = indexList.parse(JSON.parse(await wrangler(run, ["vectorize", "list", "--json"])));
  // Check every existing index before creating anything.
  for (const { name, config } of indexes) {
    if (!INDEXES.includes(name)) continue;
    const differs = [
      config.dimensions !== DIMENSIONS && `dimensions ${config.dimensions}, want ${DIMENSIONS}`,
      config.metric !== METRIC && `metric ${config.metric}, want ${METRIC}`,
    ].filter(Boolean);
    if (differs.length > 0) {
      throw new Error(`Vectorize index ${name} has the wrong shape: ${differs.join("; ")}`);
    }
  }

  const rows: Row[] = [];
  for (const name of INDEXES) {
    const exists = indexes.some((index) => index.name === name);
    if (!exists) {
      // --update-config=false stops wrangler from offering to edit wrangler.jsonc.
      await wrangler(run, [
        "vectorize",
        "create",
        name,
        `--dimensions=${DIMENSIONS}`,
        `--metric=${METRIC}`,
        "--update-config=false",
      ]);
    }
    rows.push({ resource: `vectorize index ${name}`, status: exists ? "exists" : "created" });
    rows.push(...(await provisionMetadata(name, { run, sleep })));
  }
  return rows;
}

async function listMetadata(index: string, run: Runner) {
  const args = ["vectorize", "list-metadata-index", index, "--json"];
  return metadataList.parse(JSON.parse(await wrangler(run, args)));
}

async function provisionMetadata(index: string, { run, sleep }: Deps): Promise<Row[]> {
  const present = await listMetadata(index, run);
  for (const { propertyName, indexType } of present) {
    if (PROPERTIES.includes(propertyName) && indexType.toLowerCase() !== "string") {
      throw new Error(`Metadata index ${index}.${propertyName} has type ${indexType}, want string`);
    }
  }
  const missing = PROPERTIES.filter((p) => !present.some((m) => m.propertyName === p));
  for (const property of missing) {
    await wrangler(run, [
      "vectorize",
      "create-metadata-index",
      index,
      `--property-name=${property}`,
      "--type=string",
    ]);
  }
  if (missing.length > 0) await waitForMetadata(index, { run, sleep });
  return PROPERTIES.map((property) => ({
    resource: `metadata index ${index}.${property}`,
    status: missing.includes(property) ? "created" : "exists",
  }));
}

// Creation is asynchronous; without waiting, an immediate second run would create them again.
async function waitForMetadata(index: string, { run, sleep }: Deps): Promise<void> {
  for (let attempt = 1; attempt <= POLL_TRIES; attempt++) {
    const present = await listMetadata(index, run);
    if (PROPERTIES.every((p) => present.some((m) => m.propertyName === p))) return;
    if (attempt < POLL_TRIES) await sleep(POLL_MS);
  }
  throw new Error(`Metadata indexes of ${index} are still not visible; run provision again later`);
}
