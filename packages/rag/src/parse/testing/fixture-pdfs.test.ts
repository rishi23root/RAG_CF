/// <reference types="node" />
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  FIXTURE_NAMES,
  makeEncryptedPdf,
  makeFixturePdf,
  makePagedPdf,
} from "./fixture-pdfs";

const FIXTURES_DIR = new URL("../../../../../fixtures/pdfs/", import.meta.url);

describe("committed fixture pdfs", () => {
  it.each(FIXTURE_NAMES)("%s is byte-for-byte reproducible", async (name) => {
    const generated = Buffer.from(await makeFixturePdf(name));
    const committed = await readFile(new URL(`${name}.pdf`, FIXTURES_DIR));

    expect(Buffer.compare(generated, committed)).toBe(0);
    expect(generated.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });
});

describe("generated test pdfs", () => {
  it("makePagedPdf gives equal bytes for equal input", async () => {
    const first = Buffer.from(await makePagedPdf(3));
    const second = Buffer.from(await makePagedPdf(3));

    expect(first.equals(second)).toBe(true);
  });

  it.each(["user", "owner"] as const)("makeEncryptedPdf(%s) declares /Encrypt", async (kind) => {
    const bytes = Buffer.from(await makeEncryptedPdf(kind));

    expect(bytes.includes(Buffer.from("/Encrypt", "ascii"))).toBe(true);
  });
});
