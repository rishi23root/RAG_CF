import { expect, test } from "@playwright/test";
import { highlightHtml } from "../apps/web/components/pdf-viewer/highlight-html";
import { locate } from "../apps/web/components/pdf-viewer/locate";

// Pure matching rules for source highlights; no browser needed.

test("a Markdown table row is found across the cell items of a PDF", () => {
  const parts = ["2026-01-17", "TX-1045", "Software licence", "865.00"];
  const ranges = locate(parts, "| 2026-01-17 | TX-1045 | Software licence | 865.00 |");
  expect(ranges).toEqual([[[0, 10]], [[0, 7]], [[0, 16]], [[0, 6]]]);
});

test("ligatures and a hyphenated line break still match", () => {
  const parts = ["Insur-", "ance proﬁted"];
  const ranges = locate(parts, "Insurance profited");
  // The hyphen is not a kept character, so the first item ends at "insur".
  expect(ranges).toEqual([[[0, 5]], [[0, parts[1]!.length]]]);
});

test("a snippet cut in the middle of a word still matches", () => {
  const text = "The quick brown fox jumps over the lazy dog near the river bank.";
  const ranges = locate([text], "The quick brown fox jumps over the la");
  expect(ranges).toEqual([[[0, 37]]]);
});

test("a short text that occurs twice is not marked", () => {
  expect(locate(["Fee 20 and fee 20"], "fee 20")).toEqual([[]]);
});

test("a snippet that is not in the text gives empty lists", () => {
  expect(locate(["abc", "def"], "completely different sentence here")).toEqual([[], []]);
});

test("PDF text is escaped before it becomes HTML, matched or not", () => {
  const text = '<img src=x onerror="window.__xss=1"> & fee';
  const html = highlightHtml(text, [[text.indexOf("fee"), text.length]]);
  expect(html).toBe("&lt;img src=x onerror=&quot;window.__xss=1&quot;&gt; &amp; <mark>fee</mark>");
  expect(highlightHtml("a<b", [])).toBe("a&lt;b");
});
