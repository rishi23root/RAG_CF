import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log, workspaceHash } from "./log";

const SRC = path.resolve(import.meta.dirname, "..");

function listSources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return listSources(full);
    return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [full] : [];
  });
}

describe("log", () => {
  let out: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    out = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes one JSON line with the event and the allowed fields", () => {
    log("ingest.status", { versionId: "V1", status: "ready", progress: 100, durationMs: 12 });
    expect(out).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(out.mock.calls[0]?.[0]))).toEqual({
      event: "ingest.status",
      versionId: "V1",
      status: "ready",
      progress: 100,
      durationMs: 12,
    });
  });

  it("drops undefined values and keeps null, false and zero", () => {
    log("http.request", { requestId: "R1", workspaceHash: undefined, httpStatus: 0, refused: false, model: null });
    expect(JSON.parse(String(out.mock.calls[0]?.[0]))).toEqual({
      event: "http.request",
      requestId: "R1",
      httpStatus: 0,
      refused: false,
      model: null,
    });
  });

  it("replaces a raw workspaceId with its workspaceHash and keeps the raw id out of the line", () => {
    const raw = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    log("ingest.status", { workspaceId: raw, status: "ready" });
    const line = String(out.mock.calls[0]?.[0]);
    expect(JSON.parse(line)).toEqual({
      event: "ingest.status",
      workspaceHash: workspaceHash(raw),
      status: "ready",
    });
    expect(line).not.toContain(raw);
  });

  it("hashes workspaceId when both workspaceId and workspaceHash are given", () => {
    const raw = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    log("ingest.status", { workspaceId: raw, workspaceHash: "deadbeef" });
    const parsed = JSON.parse(String(out.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(parsed.workspaceHash).toBe(workspaceHash(raw));
    expect(parsed).not.toHaveProperty("workspaceId");
  });

  it("throws on a field that is not allow-listed, names the key and not the value", () => {
    const secret = "SENTINEL_VALUE_abc123";
    let thrown: unknown;
    try {
      // The type rejects this key; the cast reaches the run-time check the type cannot see.
      log("upload", { filename: secret } as unknown as Parameters<typeof log>[1]);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain("filename");
    expect(message).not.toContain(secret);
    expect(out).not.toHaveBeenCalled();
  });

  it("throws on a value longer than 200 characters and names the key only", () => {
    const long = "x".repeat(201);
    expect(() => log("upload", { errorCode: long })).toThrow("log: invalid value for errorCode");
    expect(out).not.toHaveBeenCalled();
  });

  it("throws on an object value without naming it", () => {
    expect(() => log("upload", { count: { leak: "SENTINEL" } } as unknown as Parameters<typeof log>[1])).toThrow(
      "log: invalid value for count",
    );
  });
});

describe("workspaceHash", () => {
  it("returns 8 lower-case hex characters, stable for one id and different across ids", () => {
    const hash = workspaceHash("01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(hash).toMatch(/^[0-9a-f]{8}$/);
    expect(workspaceHash("01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe(hash);
    expect(workspaceHash("01ARZ3NDEKTSV4RRFFQ69G5FAW")).not.toBe(hash);
    expect(hash).not.toContain("01ARZ3NDEKTSV4RRFFQ69G5FAV");
  });
});

describe("console use in apps/api/src", () => {
  it("is confined to lib/log.ts", () => {
    const offenders = listSources(SRC)
      .filter((file) => !file.endsWith(path.join("lib", "log.ts")))
      .filter((file) => readFileSync(file, "utf8").includes("console."))
      .map((file) => path.relative(SRC, file));
    expect(offenders).toEqual([]);
  });
});
