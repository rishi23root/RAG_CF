import { describe, expect, it } from "vitest";
import { newId } from "../../src/lib/ids";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function decodeTime(id: string): number {
  let t = 0;
  for (const ch of id.slice(0, 10)) {
    t = t * 32 + ALPHABET.indexOf(ch);
  }
  return t;
}

describe("newId", () => {
  it("is 26 characters of the Crockford base32 alphabet", () => {
    const id = newId();
    expect(id).toHaveLength(26);
    for (const ch of id) {
      expect(ALPHABET).toContain(ch);
    }
  });

  it("sorts by time", () => {
    const t1 = 1_700_000_000_000;
    const t2 = t1 + 1;
    expect(newId(t1) < newId(t2)).toBe(true);
  });

  it("encodes the given time in its first 10 characters", () => {
    const t = 1_786_000_123_456;
    expect(decodeTime(newId(t))).toBe(t);
  });

  it("produces 1000 distinct ids", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      ids.add(newId());
    }
    expect(ids.size).toBe(1000);
  });
});
