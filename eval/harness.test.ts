import { describe, expect, it } from "vitest";
import type { Citation } from "../packages/shared/src/chat-events";
import { passageFor } from "./harness";

describe("passageFor", () => {
  it("keeps the citation number, so the scorer can match a [n] marker to the passage", () => {
    const citation: Citation = {
      n: 3,
      documentId: "DOC",
      versionId: "VER",
      versionNo: 2,
      title: "handbook.md",
      pageStart: 4,
      pageEnd: 5,
      chunkId: "CH",
      kind: "text",
      snippet: "snippet",
      source: "text",
    };
    expect(passageFor(citation, "handbook", "passage text")).toEqual({
      n: 3,
      doc: "handbook",
      versionNo: 2,
      pageStart: 4,
      pageEnd: 5,
      text: "passage text",
    });
  });
});
