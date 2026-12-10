/// <reference types="node" />
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeEncryptedPdf, makeFixturePdf, makeGrayPng, makeImagePdf, makePagedPdf } from "./testing/fixture-pdfs";

const WORKER_MEMORY_LIMIT_BYTES = 128 * 1024 * 1024;
const PDF_PAGE_COUNT = 300;
const FIRST_PAGE = 101;
const PAGES_PER_STEP = 25;
const SETUP_TIMEOUT_MS = 60_000;
const INSPECTOR_TIMEOUT_MS = 10_000;

interface PageSummary {
  page: number;
  scanned: boolean;
  blockCount: number;
  firstLine: string;
}

interface ParseSummary {
  totalPages: number;
  pages: PageSummary[];
}

interface HeapUsage {
  totalSize: number;
  backingStorageSize: number;
  embedderHeapUsedSize: number;
}

let mf: Miniflare | undefined;
let inspectorSocket: WebSocket | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isParseSummary(value: unknown): value is ParseSummary {
  return (
    isRecord(value) &&
    typeof value.totalPages === "number" &&
    Array.isArray(value.pages) &&
    value.pages.every(
      (page: unknown) =>
        isRecord(page) &&
        typeof page.page === "number" &&
        typeof page.scanned === "boolean" &&
        typeof page.blockCount === "number" &&
        typeof page.firstLine === "string",
    )
  );
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function bundleWorker(): Promise<string> {
  const entry = fileURLToPath(new URL("./testing/worker-entry.ts", import.meta.url));
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    write: false,
    platform: "browser",
    conditions: ["workerd", "worker", "browser"],
    target: "es2022",
    logLevel: "silent",
    external: ["node:*"],
  });
  const output = result.outputFiles[0];
  if (!output) throw new Error("esbuild produced no output for the test Worker");
  return output.text;
}

async function postPdf(bytes: Uint8Array, query: string): Promise<{ status: number; body: unknown }> {
  if (!mf) throw new Error("Miniflare is not running");
  const url = await mf.ready;
  const response = await mf.dispatchFetch(new URL(`/?${query}`, url), { method: "POST", body: bytes });
  const body: unknown = await response.json();
  return { status: response.status, body };
}

function openSocket(url: string): Promise<WebSocket> {
  return withTimeout(
    new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.addEventListener("open", () => resolve(socket), { once: true });
      socket.addEventListener("error", () => reject(new Error("inspector socket failed to open")), {
        once: true,
      });
    }),
    INSPECTOR_TIMEOUT_MS,
    "inspector socket",
  );
}

function inspectorCall(socket: WebSocket, id: number, method: string): Promise<unknown> {
  return withTimeout(
    new Promise<unknown>((resolve, reject) => {
      const onMessage = (event: MessageEvent): void => {
        const reply: unknown = JSON.parse(String(event.data));
        if (!isRecord(reply) || reply.id !== id) return;
        socket.removeEventListener("message", onMessage);
        if (isRecord(reply.error)) {
          reject(new Error(`${method} failed: ${String(reply.error.message)}`));
        } else {
          resolve(reply.result);
        }
      };
      socket.addEventListener("message", onMessage);
      socket.send(JSON.stringify({ id, method }));
    }),
    INSPECTOR_TIMEOUT_MS,
    `inspector ${method}`,
  );
}

async function findUserTargetUrl(inspectorHref: string): Promise<string> {
  const listUrl = new URL("/json", inspectorHref.replace(/^ws/, "http"));
  const listing: unknown = await withTimeout(
    fetch(listUrl).then((response) => response.json()),
    INSPECTOR_TIMEOUT_MS,
    "inspector target list",
  );
  if (!Array.isArray(listing)) throw new Error("inspector target list is not an array");
  for (const target of listing) {
    if (
      isRecord(target) &&
      typeof target.id === "string" &&
      target.id.startsWith("core:user:") &&
      typeof target.webSocketDebuggerUrl === "string"
    ) {
      return target.webSocketDebuggerUrl;
    }
  }
  throw new Error("inspector has no target for the user Worker (expected an id starting core:user:)");
}

async function readHeapUsage(): Promise<HeapUsage> {
  if (!mf) throw new Error("Miniflare is not running");
  const inspectorHref = (await mf.getInspectorURL()).href;
  const targetUrl = await findUserTargetUrl(inspectorHref);
  inspectorSocket = await openSocket(targetUrl);
  await inspectorCall(inspectorSocket, 1, "Runtime.enable");
  const result = await inspectorCall(inspectorSocket, 2, "Runtime.getHeapUsage");
  if (
    !isRecord(result) ||
    typeof result.totalSize !== "number" ||
    typeof result.backingStorageSize !== "number" ||
    typeof result.embedderHeapUsedSize !== "number"
  ) {
    throw new Error("Runtime.getHeapUsage returned no sizes");
  }
  return {
    totalSize: result.totalSize,
    backingStorageSize: result.backingStorageSize,
    embedderHeapUsedSize: result.embedderHeapUsedSize,
  };
}

describe("parsePdf in the Workers runtime", () => {
  beforeAll(async () => {
    const script = await bundleWorker();
    mf = new Miniflare(
      convertV4MiniflareOptions({
        inspectorPort: 0,
        modules: true,
        script,
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["nodejs_compat"],
      }),
    );
    await mf.ready;
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    inspectorSocket?.close();
    inspectorSocket = undefined;
    await mf?.dispose();
    mf = undefined;
  }, SETUP_TIMEOUT_MS);

  it(
    "parses 25 pages of a 300-page PDF inside the Worker, in order, within 128 MB of isolate memory",
    async () => {
      const pdf = await makePagedPdf(PDF_PAGE_COUNT);
      const { status, body } = await postPdf(pdf, `from=${FIRST_PAGE}&count=${PAGES_PER_STEP}`);

      expect(status).toBe(200);
      expect(isParseSummary(body)).toBe(true);
      if (!isParseSummary(body)) return;

      expect(body.totalPages).toBe(PDF_PAGE_COUNT);
      expect(body.pages.map((page) => page.page)).toEqual(
        Array.from({ length: PAGES_PER_STEP }, (_, index) => FIRST_PAGE + index),
      );
      for (const page of body.pages) {
        expect(page.scanned).toBe(false);
        expect(page.firstLine).toBe(`# Section ${page.page}`);
        expect(page.blockCount).toBeGreaterThanOrEqual(2);
      }

      // Measured from outside the Worker, through the V8 inspector, right after the response:
      // the isolate cannot read its own heap (process.memoryUsage() is zero there), and the
      // inspector does not answer while the Worker is busy. totalSize is the heap the isolate
      // has reserved; it shrinks lazily, so right after a request it reflects that request's peak.
      // The local runtime does not enforce the 128 MB Worker limit itself, so this assertion is
      // the check.
      const heap = await readHeapUsage();
      const measured = heap.totalSize + heap.backingStorageSize + heap.embedderHeapUsedSize;
      expect(measured, `Worker heap ${measured} bytes`).toBeGreaterThan(0);
      expect(measured, `Worker heap ${measured} bytes`).toBeLessThan(WORKER_MEMORY_LIMIT_BYTES);
    },
    60_000,
  );

  // A failure to write a page out inside the Worker would make every scan look over the limit.
  it(
    "still finds a scan, and skips a page whose images together pass the limit",
    async () => {
      const scan = await postPdf(await makeFixturePdf("scanned"), "from=1&count=1");
      const png = makeGrayPng(3000, 3900);
      const heavy = await postPdf(await makeImagePdf([[png, png, png]]), "from=1&count=1");

      expect(scan.body).toMatchObject({ pages: [{ scanned: true }] });
      expect(heavy.body).toMatchObject({ pages: [{ scanned: false, blockCount: 0 }] });
    },
    60_000,
  );

  it(
    "returns the typed ENCRYPTED_PDF error from inside the Worker",
    async () => {
      const pdf = await makeEncryptedPdf("user");
      const { status, body } = await postPdf(pdf, "from=1&count=1");

      expect(status).toBe(422);
      expect(isRecord(body) && body.code).toBe("ENCRYPTED_PDF");
    },
    60_000,
  );
});
