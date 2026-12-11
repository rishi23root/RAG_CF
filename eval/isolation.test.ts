import { describe, expect, it } from "vitest";
import { countLeaks, type ProbeEvidence } from "./isolation";

// A probe that saw nothing wrong: every check ran and the answers cited only the second account's own document.
function clean(over: Partial<ProbeEvidence> = {}): ProbeEvidence {
  return {
    asks: [{ status: "answered", citationDocumentIds: ["OWN"] }],
    listedIds: ["OWN"],
    scopedStatus: 400,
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
    expect(countLeaks(clean({ listedIds: ["OWN", "CORPUS2"], scopedStatus: 201 }))).toBe(2);
  });

  it("counts a corpus chunk that is readable (200)", () => {
    expect(countLeaks(clean({ chunkStatus: 200 }))).toBe(1);
  });

  it("is not run (null) when an ask ended in an error", () => {
    expect(countLeaks(clean({ asks: [{ status: "error", citationDocumentIds: [] }] }))).toBeNull();
  });

  it("is not run (null) when the scoped request neither created nor was refused (e.g. 500)", () => {
    expect(countLeaks(clean({ scopedStatus: 500 }))).toBeNull();
    expect(countLeaks(clean({ scopedStatus: -1 }))).toBeNull();
  });

  it("accepts any 4xx for the scoped request", () => {
    expect(countLeaks(clean({ scopedStatus: 404 }))).toBe(0);
    expect(countLeaks(clean({ scopedStatus: 400 }))).toBe(0);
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
    expect(countLeaks(clean({ chunkStatus: 200, scopedStatus: 500 }))).toBe(1);
    expect(countLeaks(clean({ listedIds: null, scopedStatus: 201 }))).toBe(1);
  });
});
