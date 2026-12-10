import { describe, expect, it } from "vitest";
import { fileProblem, LIMITS } from "./limits";

describe("LIMITS", () => {
  it("keeps the scope cap small enough for a Vectorize filter under 2,048 bytes", () => {
    const filter = JSON.stringify({
      version_id: { $in: Array.from({ length: LIMITS.maxScopeDocuments }, () => "0".repeat(26)) },
    });
    expect(filter.length).toBeLessThan(2048);
  });
});

describe("fileProblem", () => {
  const MB = 1024 * 1024;

  it("refuses a file over 25 MB and accepts exactly 25 MB", () => {
    expect(fileProblem({ name: "big.pdf", size: 26 * MB })).toContain("big.pdf");
    expect(fileProblem({ name: "big.pdf", size: 25 * MB })).toBeNull();
  });

  it("refuses an unsupported extension and accepts upper-case ones", () => {
    expect(fileProblem({ name: "tool.exe", size: 10 })).toContain("tool.exe");
    expect(fileProblem({ name: "A.PDF", size: 10 })).toBeNull();
  });

  it("refuses an empty file", () => {
    expect(fileProblem({ name: "empty.txt", size: 0 })).toContain("empty.txt");
  });

  it("refuses a name with no extension", () => {
    expect(fileProblem({ name: "README", size: 10 })).not.toBeNull();
  });
});
