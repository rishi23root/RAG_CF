import { describe, expect, it } from "vitest";
import { RETRIEVAL_LIMITS } from "../retrieve/limits";
import { rareTerms, rareTermsMatch } from "./terms";

describe("rareTerms", () => {
  it("finds none in a question of common words", () => {
    expect(rareTerms("What is the refund policy?")).toEqual([]);
  });

  it("finds numbers, with their separators and without trailing punctuation", () => {
    expect(rareTerms("What does 4,200 units cost?")).toEqual(["4,200"]);
    expect(rareTerms("Is the rate 50% higher?")).toEqual(["50"]);
  });

  it("finds codes that mix letters and digits, and hyphenated codes", () => {
    expect(rareTerms("Does BTCS3551 pay out?")).toEqual(["BTCS3551"]);
    expect(rareTerms("Is ISO-9001 certified?")).toEqual(["ISO-9001"]);
  });

  it("finds all-caps acronyms of two or more letters", () => {
    expect(rareTerms("Is the NDA signed?")).toEqual(["NDA"]);
    expect(rareTerms("Is the IT team on call?")).toEqual(["IT"]);
  });

  it("finds a capitalised word that is not at the start of a sentence", () => {
    expect(rareTerms("Who approved the Berlin office lease?")).toEqual(["Berlin"]);
  });

  it("keeps a proper noun that starts a sentence", () => {
    expect(rareTerms("Berlin rent is high. Who signed it?")).toEqual(["Berlin"]);
    expect(rareTerms("Show it! Berlin is out.")).toEqual(["Berlin"]);
  });

  it("drops a common opening word at the start of a sentence", () => {
    expect(rareTerms("What is the refund policy?")).toEqual([]);
    expect(rareTerms("Summarise the report")).toEqual([]);
    expect(rareTerms("Please list the fees")).toEqual([]);
    expect(rareTerms("Is the fee fixed? The term too.")).toEqual([]);
  });

  it("drops a contraction at the start of a sentence, with either apostrophe", () => {
    expect(rareTerms("Isn't it free?")).toEqual([]);
    expect(rareTerms("Don’t they pay?")).toEqual([]);
  });

  it("keeps a possessive proper noun that opens a question", () => {
    expect(rareTerms("Acme's fee is what?")).toEqual(["Acme"]);
  });

  it("keeps an ordinary word that opens a sentence and is not a common opener (a documented limit)", () => {
    expect(rareTerms("Revenue grew in 2020.")).toEqual(["Revenue", "2020"]);
  });

  it("strips a possessive 's and a curly one, then classifies the stem", () => {
    expect(rareTerms("What is Acme's refund policy?")).toEqual(["Acme"]);
    expect(rareTerms("What is Acme’s policy?")).toEqual(["Acme"]);
    expect(rareTerms("Is BTCS3551's term fixed?")).toEqual(["BTCS3551"]);
  });

  it("does not treat words of a caseless script as all-caps terms", () => {
    expect(rareTerms("ما هو سعر BTCS3551؟")).toEqual(["BTCS3551"]);
    expect(rareTerms("מה המחיר של BTCS3551?")).toEqual(["BTCS3551"]);
  });

  it("never treats the pronoun I as rare", () => {
    expect(rareTerms("Can I cancel my plan?")).toEqual([]);
    expect(rareTerms("Tell me if I’d qualify")).toEqual([]);
    expect(rareTerms("Am I I'm covered?")).toEqual([]);
  });

  it("keeps the proper noun after the pronoun I", () => {
    expect(rareTerms("What did I pay in June?")).toEqual(["June"]);
  });

  it("deduplicates case-insensitively and keeps the first spelling and order", () => {
    expect(rareTerms("Did BTCS3551 and btcs3551 match?")).toEqual(["BTCS3551"]);
    expect(rareTerms("Is the ISO-9001 audit at Berlin on 2020 done?")).toEqual(["ISO-9001", "Berlin", "2020"]);
  });

  it("normalises compatibility characters with NFKC", () => {
    expect(rareTerms("Is ＢＴＣＳ３５５１ valid?")).toEqual(["BTCS3551"]);
  });
});

describe("rareTermsMatch", () => {
  it("returns null when there are no rare terms", () => {
    expect(rareTermsMatch("What is the refund policy?")).toBeNull();
  });

  it("returns one quoted phrase for a single term", () => {
    expect(rareTermsMatch("What does BTCS3551 cover?")).toBe('"btcs3551"');
  });

  it("requires all rare terms, joined with AND", () => {
    expect(rareTermsMatch("Is ISO-9001 and 4,200 units?")).toBe('"iso 9001" AND "4 200"');
  });

  it("returns null when there are more terms than the query limit allows", () => {
    const max = RETRIEVAL_LIMITS.maxQueryTerms;
    const codes = (count: number): string => Array.from({ length: count }, (_, i) => `CODE${i}X`).join(" ");
    expect(rareTermsMatch(`What is ${codes(max)}?`)).not.toBeNull();
    expect(rareTermsMatch(`What is ${codes(max + 1)}?`)).toBeNull();
  });
});
