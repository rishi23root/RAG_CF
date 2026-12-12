import { describe, expect, it } from "vitest";
import { RETRIEVAL_LIMITS } from "./limits";
import { sanitizeFtsQuery } from "./sanitize";

const SAFE = /^"[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*"(?: OR "[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*")*$/u;

const HOSTILE: string[] = [
  '"unbalanced',
  'unbalanced"',
  "NEAR(a b, 3)",
  "col:term",
  "^start",
  "a OR",
  "OR",
  '"',
  "'",
  "\u0000",
  "😀🔥",
  "中文 检索",
  "مرحبا بالعالم",
  "‮evil‬",
  "'); DROP TABLE x; --",
  "a*b+c-d",
  "foo) OR (bar",
  "NOT",
  "a\nb\tc",
  '"a" OR "b"',
  'x"y',
  "*",
  "a AND NOT b",
  "x".repeat(5000),
];

describe("sanitizeFtsQuery", () => {
  it("strips operators and keeps AND/NOT only as quoted terms", () => {
    const out = sanitizeFtsQuery('foo* AND bar NOT "baz"');
    expect(out).toBe('"foo" OR "and" OR "bar" OR "not" OR "baz"');
    expect(out).not.toMatch(/[*^:()\-+]/);
  });

  it("quotes each whitespace token", () => {
    expect(sanitizeFtsQuery("hello world")).toBe('"hello" OR "world"');
  });

  it("joins phrases with OR", () => {
    expect(sanitizeFtsQuery("one two three")).toContain(' OR ');
    expect(sanitizeFtsQuery("one two three")).toBe('"one" OR "two" OR "three"');
  });

  it("keeps numbers and codes", () => {
    expect(sanitizeFtsQuery("BTCS3551 4,200 2026")).toBe('"btcs3551" OR "4 200" OR "2026"');
  });

  it("splits a hyphenated code and an apostrophe into runs", () => {
    expect(sanitizeFtsQuery("A-12")).toBe('"a 12"');
    expect(sanitizeFtsQuery("don't")).toBe('"don t"');
  });

  it("returns null when nothing is left", () => {
    expect(sanitizeFtsQuery("")).toBeNull();
    expect(sanitizeFtsQuery("   ")).toBeNull();
    expect(sanitizeFtsQuery("*** () ^ : -")).toBeNull();
  });

  it("dedupes phrases, keeping the first occurrence, case-insensitively", () => {
    expect(sanitizeFtsQuery("Foo foo FOO bar")).toBe('"foo" OR "bar"');
  });

  it("caps the number of phrases at maxQueryTerms", () => {
    expect(RETRIEVAL_LIMITS.maxQueryTerms).toBe(32);
    const words = Array.from({ length: 40 }, (_, i) => `term${i}`);
    const expected = words
      .slice(0, 32)
      .map((w) => `"${w}"`)
      .join(" OR ");
    expect(sanitizeFtsQuery(words.join(" "))).toBe(expected);
  });

  it("drops SQL and other hostile input into literal quoted terms", () => {
    expect(sanitizeFtsQuery("'); DROP TABLE x; --")).toBe('"drop" OR "table" OR "x"');
  });

  it("keeps CJK letters as terms", () => {
    expect(sanitizeFtsQuery("中文 检索")).toBe('"中文" OR "检索"');
  });

  it.each(HOSTILE)("returns null or a safe FTS expression for %j", (input) => {
    const out = sanitizeFtsQuery(input);
    expect(out === null || SAFE.test(out)).toBe(true);
  });

  it("always matches the safe pattern for ordinary input", () => {
    const out = sanitizeFtsQuery("what is the fee for 4,200 units? (urgent)");
    expect(out).not.toBeNull();
    expect(out).toMatch(SAFE);
  });
});
