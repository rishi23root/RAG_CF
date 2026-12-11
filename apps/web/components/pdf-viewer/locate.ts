// Finds the passage of a citation snippet in text split into parts (PDF text items, or Markdown text nodes).
// Matching ignores case, accents, spaces, line breaks and Markdown punctuation, so a snippet still matches
// when the PDF splits a line, a word or a table cell into several items.

type Hit = { part: number; start: number; end: number };
type Haystack = {
  text: string;
  /** For each kept character: its original offsets in its part. */
  pieces: { part: number; start: number; end: number }[];
  /** For each UTF-16 unit of `text`: the index of its piece. */
  at: number[];
};

const KEEP = /[\p{L}\p{N}]/u;

/** The kept characters of one code point, lowercased and decomposed. */
function* folded(codePoint: string): Generator<string> {
  for (const c of codePoint.normalize("NFKD").toLowerCase()) {
    if (KEEP.test(c)) yield c;
  }
}

function haystackOf(parts: string[]): Haystack {
  const pieces: Haystack["pieces"] = [];
  const at: number[] = [];
  let text = "";
  parts.forEach((part, index) => {
    let offset = 0;
    for (const codePoint of part) {
      const start = offset;
      offset += codePoint.length;
      for (const c of folded(codePoint)) {
        for (let unit = 0; unit < c.length; unit++) at.push(pieces.length);
        pieces.push({ part: index, start, end: offset });
        text += c;
      }
    }
  });
  return { text, pieces, at };
}

const fold = (value: string): string => [...value].flatMap((cp) => [...folded(cp)]).join("");

/** Lines of the snippet as plain text: table separators, quote and list markers and link targets removed. */
function snippetLines(snippet: string): string[] {
  return snippet.split(/\r?\n/).flatMap((raw) => {
    if (/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(raw)) return [];
    const line = raw
      .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)+/, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .trim();
    return line ? [line] : [];
  });
}

/** Adds the hits for one needle, following the length rule. Returns whether it was marked. */
function mark(haystack: Haystack, needle: string, hits: Hit[]): boolean {
  if (needle.length < 4) return false;
  const first = haystack.text.indexOf(needle);
  if (first === -1) return false;
  if (needle.length < 12 && haystack.text.indexOf(needle, first + 1) !== -1) return false;
  // One hit per part: from the first to the last kept character of the match in that part.
  const perPart = new Map<number, Hit>();
  for (let k = haystack.at[first]!; k <= haystack.at[first + needle.length - 1]!; k++) {
    const piece = haystack.pieces[k]!;
    const hit = perPart.get(piece.part);
    if (hit) hit.end = piece.end;
    else {
      const created = { part: piece.part, start: piece.start, end: piece.end };
      perPart.set(piece.part, created);
      hits.push(created);
    }
  }
  return true;
}

function markLine(haystack: Haystack, line: string, hits: Hit[]): void {
  if (mark(haystack, fold(line), hits)) return;
  if (line.startsWith("|")) {
    for (const cell of line.replace(/^\|/, "").split(/(?<!\\)\|/)) mark(haystack, fold(cell), hits);
    return;
  }
  for (const sentence of line.split(/(?<=[.!?])\s+/)) mark(haystack, fold(sentence), hits);
}

/** Ranges per part, sorted and merged, as [start, end) offsets into that part's original string. */
export function locate(parts: string[], snippet: string): [start: number, end: number][][] {
  const haystack = haystackOf(parts);
  const hits: Hit[] = [];
  for (const line of snippetLines(snippet)) markLine(haystack, line, hits);
  return parts.map((_, part) => {
    const ranges = hits
      .filter((hit) => hit.part === part)
      .map((hit): [number, number] => [hit.start, hit.end])
      .sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const range of ranges) {
      const last = merged[merged.length - 1];
      if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
      else merged.push([...range]);
    }
    return merged;
  });
}
