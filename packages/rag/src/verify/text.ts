// Tokenising, stemming and number/quote extraction used by the answer verifier. Pure.

const STOPWORDS = new Set(
  (
    "a about above across additionally after again against all also although always am among an and another any " +
    "are around as at be became because become been before being below between both but by can cannot could " +
    "did do does doing done down during each either else enough etc even ever every few for from further had " +
    "has have having he her here hers herself him himself his how however i if in into is it its itself just " +
    "least less let like may me might more most much must my myself neither no nor not now of off often on once " +
    "one only onto or other others otherwise our ours ourselves out over own per perhaps quite rather really " +
    "same shall she should since so some such than that the their theirs them themselves then there therefore " +
    "these they this those though through thus to too toward towards under until up upon us use used very via " +
    "was we well were what whatever when whenever where whether which while who whoever whole whom whose why " +
    "will with within without would yet you your yours yourself yourselves two three"
  ).split(/\s+/),
);

/** Lowercased content words: letter-led tokens of 2+ characters that are not stopwords. */
export function contentWords(text: string): string[] {
  const words: string[] = [];
  for (const match of text.normalize("NFC").toLowerCase().matchAll(/\p{L}[\p{L}\p{N}]*/gu)) {
    const word = match[0];
    if (word.length >= 2 && !STOPWORDS.has(word)) words.push(word);
  }
  return words;
}

// Ordered suffix rules; the first rule that matches and leaves a stem of 3+ letters wins.
const SUFFIX_RULES: readonly [suffix: string, replacement: string][] = [
  ["ies", "y"],
  ["sses", "ss"],
  ["ing", ""],
  ["edly", ""],
  ["ed", ""],
  ["ly", ""],
  ["es", ""],
  ["s", ""],
];

export function stem(word: string): string {
  for (const [suffix, replacement] of SUFFIX_RULES) {
    if (!word.endsWith(suffix)) continue;
    if (suffix === "s" && word.endsWith("ss")) return word;
    const base = word.slice(0, word.length - suffix.length) + replacement;
    if (base.length >= 3) return base;
  }
  return word;
}

/** Distinct stems of the content words in `text`. */
export function contentStems(text: string): Set<string> {
  return new Set(contentWords(text).map(stem));
}

/** The stem of every content-word occurrence in `text`, in order. */
export function contentStemList(text: string): string[] {
  return contentWords(text).map(stem);
}

// Dashes that act as a minus sign when they are not joined to a preceding digit or letter.
const DASH_BEFORE_DIGIT = /(?<![\p{L}\p{N}])[‐-―−﹘﹣－-](?=\d)/gu;
const DATE = /(?<![\p{L}\p{N}])(\d{1,4})([-/.])(\d{1,2})\2(\d{1,4})(?!\p{N})/gu;
const THOUSANDS = /(?<=\d)[,\u00A0\u2009\u202F'\u2019](?=\d{3}(?!\d))/gu;
const NUMBER = /(?<![\p{L}\p{N}])(-)?(\d+(?:\.\d+)?)(?:st|nd|rd|th)?(\s?%|\s+percent\b)?/giu;

export interface NumberToken {
  /** Canonical form: `1200`, `-5`, `3.5`, or a date `2026-3-1`. */
  key: string;
  percent: boolean;
  date: boolean;
}

function canonical(digits: string): string {
  return String(Number(digits));
}

/** Numbers in `text`, with thousands separators, minus signs, percents and dates normalised. */
export function extractNumbers(raw: string): NumberToken[] {
  const text = raw.normalize("NFC");
  const tokens: NumberToken[] = [];
  const withoutDates = text.replace(DASH_BEFORE_DIGIT, "-").replace(DATE, (_match, a: string, _sep: string, b: string, c: string) => {
    tokens.push({ key: [a, b, c].map(canonical).join("-"), percent: false, date: true });
    return " ";
  });
  for (const match of withoutDates.replace(THOUSANDS, "").matchAll(NUMBER)) {
    const minus = match[1] ?? "";
    const digits = match[2] ?? "";
    const suffix = match[3] ?? "";
    tokens.push({ key: canonical(minus + digits), percent: suffix.trim().length > 0, date: false });
  }
  return tokens;
}

/**
 * The keys a source offers for a number: the plain value (a plain number may match a percent),
 * the `%` form of a percent, and the parts of a date.
 */
export function numberKeys(text: string): Set<string> {
  const keys = new Set<string>();
  for (const token of extractNumbers(text)) {
    keys.add(token.key);
    if (token.percent) keys.add(`${token.key}%`);
    if (token.date) for (const part of token.key.split("-")) keys.add(part);
  }
  return keys;
}

/** Lowercase, straight quotes and apostrophes, single spaces. */
export function normaliseForQuote(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const QUOTE_SPAN = /"([^"\n]*)"|“([^”\n]*)”/g;

/** Normalised double-quoted spans of two or more characters. */
export function quotedSpans(text: string): string[] {
  const spans: string[] = [];
  for (const match of text.matchAll(QUOTE_SPAN)) {
    const span = normaliseForQuote(match[1] ?? match[2] ?? "");
    if (span.length >= 2) spans.push(span);
  }
  return spans;
}
