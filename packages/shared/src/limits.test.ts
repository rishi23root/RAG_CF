import { describe, expect, it } from "vitest";
import { LIMITS } from "./limits";

describe("LIMITS", () => {
  it("keeps the scope cap small enough for a Vectorize filter under 2,048 bytes", () => {
    const filter = JSON.stringify({
      version_id: { $in: Array.from({ length: LIMITS.maxScopeDocuments }, () => "0".repeat(26)) },
    });
    expect(filter.length).toBeLessThan(2048);
  });
});
