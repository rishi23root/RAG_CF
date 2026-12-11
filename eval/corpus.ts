// Eval corpus: the documents the golden questions are written against.
// Paths are repo-relative, oldest version first.

export interface CorpusDoc {
  key: string;
  filename: string;
  versions: string[];
}

export const CORPUS: CorpusDoc[] = [
  { key: "report", filename: "text-report.pdf", versions: ["fixtures/pdfs/text-report.pdf"] },
  { key: "ledger", filename: "multi-page-table.pdf", versions: ["fixtures/pdfs/multi-page-table.pdf"] },
  { key: "inventory", filename: "ruled-table.pdf", versions: ["fixtures/pdfs/ruled-table.pdf"] },
  { key: "sales", filename: "borderless-table.pdf", versions: ["fixtures/pdfs/borderless-table.pdf"] },
  { key: "research", filename: "two-column.pdf", versions: ["fixtures/pdfs/two-column.pdf"] },
  {
    key: "handbook",
    filename: "handbook.md",
    versions: ["fixtures/eval/handbook-v1.md", "fixtures/eval/handbook-v2.md"],
  },
];

// The text the eval reads for a corpus file: a PDF's committed parser snapshot, anything else as is.
export function textPathFor(path: string): string {
  const pdf = ".pdf";
  return path.endsWith(pdf) ? `${path.slice(0, -pdf.length)}.md.snap` : path;
}
