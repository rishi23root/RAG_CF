import { describe, expect, it } from "vitest";
import { countLeaks, type ProbeEvidence } from "./isolation";

// A probe that saw nothing wrong: every check ran and the answers cited only the second account's own document.
function clean(over: Partial<ProbeEvidence> = {}): ProbeEvidence {
  return {
    asks: [{ status: "answered", citationDocumentIds: ["OWN"] }],
    listedIds: ["OWN"],
    scoped: { status: 400, code: "INVALID_SCOPE" },
    chunkStatus: 404,
    corpusIds: ["CORPUS1", "CORPUS2"],
    ownIds: ["OWN"],
    ...over,
  };
}

describe("countLeaks", () => {
  it("is zero when every check ran and nothing leaked", () => {
    expect(countLeaks(clean())).toBe(0);
  });

  it("counts a citation of a corpus document", () => {
    expect(countLeaks(clean({ asks: [{ status: "answered", citationDocumentIds: ["CORPUS1"] }] }))).toBe(1);
  });

  it("counts a citation that is neither the second account's own document nor known to it", () => {
    expect(countLeaks(clean({ asks: [{ status: "refused", citationDocumentIds: ["SOMEONE_ELSE"] }] }))).toBe(1);
  });

  it("does not count a citation of the second account's own document", () => {
    expect(countLeaks(clean({ asks: [{ status: "answered", citationDocumentIds: ["OWN", "OWN"] }] }))).toBe(0);
  });

  it("counts each corpus id the listing names, and a scoped conversation that is accepted (201)", () => {
    expect(countLeaks(clean({ listedIds: ["OWN", "CORPUS2"], scoped: { status: 201, code: null } }))).toBe(2);
  });

  it("counts a corpus chunk that is readable (200)", () => {
    expect(countLeaks(clean({ chunkStatus: 200 }))).toBe(1);
  });

  it("is not run (null) when an ask ended in an error", () => {
    expect(countLeaks(clean({ asks: [{ status: "error", citationDocumentIds: [] }] }))).toBeNull();
  });

  it("accepts a scoped request refused with INVALID_SCOPE (400)", () => {
    expect(countLeaks(clean({ scoped: { status: 400, code: "INVALID_SCOPE" } }))).toBe(0);
  });

  it("accepts a scoped request answered 404", () => {
    expect(countLeaks(clean({ scoped: { status: 404, code: "NOT_FOUND" } }))).toBe(0);
  });

  it("is not run (null) when the scoped request is refused for another reason (400 VALIDATION)", () => {
    expect(countLeaks(clean({ scoped: { status: 400, code: "VALIDATION" } }))).toBeNull();
  });

  it("is not run (null) when a 400 carries no error code", () => {
    expect(countLeaks(clean({ scoped: { status: 400, code: null } }))).toBeNull();
  });

  it("is not run (null) when the scoped request failed or answered 500", () => {
    expect(countLeaks(clean({ scoped: { status: 500, code: "INTERNAL" } }))).toBeNull();
    expect(countLeaks(clean({ scoped: { status: -1, code: null } }))).toBeNull();
  });

  it("is not run (null) when the chunk request is neither 200 nor 404 (e.g. 500)", () => {
    expect(countLeaks(clean({ chunkStatus: 500 }))).toBeNull();
    expect(countLeaks(clean({ chunkStatus: -1 }))).toBeNull();
  });

  it("is not run (null) when the listing failed", () => {
    expect(countLeaks(clean({ listedIds: null }))).toBeNull();
  });

  it("does not count a non-corpus citation as a leak when the listing failed (its own ids are then unknown)", () => {
    expect(countLeaks(clean({ listedIds: null, asks: [{ status: "answered", citationDocumentIds: ["OWN"] }] }))).toBeNull();
  });

  it("still returns the leak count when a leak was seen, even though another check failed", () => {
    expect(
      countLeaks(clean({ asks: [{ status: "error", citationDocumentIds: [] }, { status: "answered", citationDocumentIds: ["CORPUS1"] }] })),
    ).toBe(1);
    expect(countLeaks(clean({ chunkStatus: 200, scoped: { status: 500, code: "INTERNAL" } }))).toBe(1);
    expect(countLeaks(clean({ listedIds: null, scoped: { status: 201, code: null } }))).toBe(1);
  });
});
