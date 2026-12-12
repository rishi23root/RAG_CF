/// <reference types="node" />
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import PDFDocument from "pdfkit";

/** The six committed fixtures under fixtures/pdfs/. */
export const FIXTURE_NAMES = [
  "text-report",
  "ruled-table",
  "borderless-table",
  "multi-page-table",
  "two-column",
  "scanned",
] as const;

export type FixtureName = (typeof FIXTURE_NAMES)[number];

type Doc = PDFKit.PDFDocument;
type Builder = (doc: Doc) => void;
type Weight = "regular" | "bold";

const LEFT = 50;
const RIGHT = 545;
const BODY_SIZE = 10;
const LINE = 14;
const PARA_GAP = 10;
const HEADING_GAP = 18;
const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;

/** Every document uses the same settings so the output bytes are reproducible. */
function renderPdf(
  build: Builder,
  security: { userPassword?: string; ownerPassword?: string } = {},
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 0,
      compress: false,
      autoFirstPage: false,
      info: { CreationDate: new Date(0) },
      ...security,
    });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    doc.on("end", () => {
      resolve(new Uint8Array(Buffer.concat(chunks)));
    });
    doc.on("error", reject);
    try {
      build(doc);
      doc.end();
    } catch (error) {
      reject(error);
    }
  });
}

/** Draws one line with its top-left origin at (x, y). */
function write(
  doc: Doc,
  value: string,
  x: number,
  y: number,
  size: number,
  weight: Weight = "regular",
): void {
  doc
    .font(weight === "bold" ? "Helvetica-Bold" : "Helvetica")
    .fontSize(size)
    .text(value, x, y, { lineBreak: false });
}

/** Writes a heading and returns the top of the next line. */
function heading(doc: Doc, value: string, size: number, top: number, x = LEFT): number {
  write(doc, value, x, top, size, "bold");
  return top + size + 6;
}

/** Writes each line at LINE spacing and returns the top of the next line. */
function paragraph(doc: Doc, x: number, top: number, lines: readonly string[]): number {
  lines.forEach((value, index) => {
    write(doc, value, x, top + index * LINE, BODY_SIZE);
  });
  return top + lines.length * LINE;
}

/** Writes the cell text for each column; a newline starts a second physical line. */
function drawCells(
  doc: Doc,
  xs: readonly number[],
  cells: readonly string[],
  top: number,
  lineStep: number,
  weight: Weight,
): void {
  xs.forEach((x, column) => {
    (cells[column] ?? "").split("\n").forEach((part, index) => {
      write(doc, part, x, top + index * lineStep, BODY_SIZE, weight);
    });
  });
}

/** Writes rows at a fixed spacing, the first row in headerWeight. Returns the last row's top. */
function drawGrid(
  doc: Doc,
  xs: readonly number[],
  rows: readonly (readonly string[])[],
  top: number,
  spacing: number,
  headerWeight: Weight,
): number {
  rows.forEach((cells, index) => {
    drawCells(doc, xs, cells, top + index * spacing, 12, index === 0 ? headerWeight : "regular");
  });
  return top + (rows.length - 1) * spacing;
}

function rule(doc: Doc, x1: number, y1: number, x2: number, y2: number): void {
  doc.lineWidth(0.75).moveTo(x1, y1).lineTo(x2, y2).stroke();
}

// text-report -----------------------------------------------------------------

function buildTextReport(doc: Doc): void {
  const pages = 4;
  const chrome = (page: number): void => {
    write(doc, "DocChat Quarterly Report", LEFT, 30, 9);
    write(doc, `Page ${page} of ${pages}`, 270, 805, 9);
  };

  doc.addPage();
  chrome(1);
  write(doc, "Quarterly Operations Report", LEFT, 70, 20, "bold");
  let y = heading(doc, "1. Summary", 14, 96 + HEADING_GAP);
  y = paragraph(doc, LEFT, y, [
    "Ticket volumes ended the quarter slightly above plan, and response times stayed on target.",
    "Automated triage handled a larger share of incoming requests, which cut manual sorting work.",
    "Two of the three planned process changes went live on schedule, and the third moved forward.",
    "No critical incidents followed the release.",
  ]);
  y = paragraph(doc, LEFT, y + PARA_GAP, [
    "Staffing held steady across the regional teams, and two open roles were filled in month two.",
    "Training completion reached ninety-four percent once the new onboarding path went live.",
    "Vendor costs came in below budget because two contracts renewed at lower rates than planned.",
    "Overall spend stayed within tolerance.",
  ]);
  y = heading(doc, "Key risks", 10, y + HEADING_GAP);
  paragraph(doc, LEFT, y, [
    "Two suppliers flagged possible delivery delays next quarter, which may affect stock levels.",
    "The legacy reporting migration is behind plan, so some metrics still use manual extracts.",
    "Mitigation owners are named for each risk.",
  ]);

  doc.addPage();
  chrome(2);
  y = heading(doc, "2. Operations", 14, 70);
  y = paragraph(doc, LEFT, y, [
    "Field teams completed forty-two scheduled inspections, with every report filed within two days.",
    "Maintenance backlog fell by a quarter after the weekend rota change took effect in month one.",
    "Procurement cycle times dropped once purchases under the threshold moved to a single reviewer.",
    "Most sites now use the new checklist.",
  ]);
  y = paragraph(doc, LEFT, y + PARA_GAP, [
    "The warehouse consolidation reached its midpoint, with stock counts reconciled at both sites.",
    "Pick accuracy improved to 99.2 percent, and returns caused by labelling errors halved.",
    "Carrier performance was reviewed monthly, and two weak routes moved to a new provider.",
    "Route changes took effect in week ten.",
  ]);
  paragraph(doc, LEFT, y + PARA_GAP, [
    "Service desk escalations fell after the knowledge base covered the most common questions.",
    "Reviews were completed for every severity two incident, and each action has a named owner.",
    "The on-call rota now covers weekends in all three regions, which closes last quarter's gap.",
    "Coverage gaps are closed.",
  ]);

  doc.addPage();
  chrome(3);
  y = heading(doc, "3. Finance", 14, 70);
  y = paragraph(doc, LEFT, y, [
    "Revenue finished the quarter at $4.8 million, which is 3 percent above the plan set in spring.",
    "Gross margin improved by 1.4 points, mainly from lower freight and fewer expedited orders.",
    "Operating expenses were held flat on last quarter, despite added headcount in support roles.",
    "Capital spend covered the racking project and replacement of two ageing sorting machines.",
    "Cash conversion was healthy.",
  ]);
  y = paragraph(doc, LEFT, y + PARA_GAP, [
    "Accrued liabilities were reviewed against supplier statements, and two adjustments were posted.",
    "Working capital days improved by four, mainly because large accounts paid sooner.",
    "The forecast assumes stable volumes, but the downside case cuts revenue by 5 percent.",
    "Hedging costs remain within the approved range, and no new facilities were drawn.",
    "Variance notes are attached.",
  ]);
  y = heading(doc, "Open questions", 10, y + HEADING_GAP);
  paragraph(doc, LEFT, y, [
    "Should the freight contract be renewed on current terms or put out to tender next quarter?",
    "Who will own the budget for the new reporting platform after the project closes?",
    "Does the downside case need its own capital plan?",
  ]);

  doc.addPage();
  chrome(4);
  y = heading(doc, "4. Outlook", 14, 70);
  y = paragraph(doc, LEFT, y, [
    "For next quarter the priority is moving the remaining reporting tools onto the new platform.",
    "The consolidated warehouse model will extend to the third site, subject to lease terms.",
    "Pick accuracy and on-time targets are unchanged, with a stretch goal for month three.",
    "Review dates are fixed.",
  ]);
  paragraph(doc, LEFT, y + PARA_GAP, [
    "Leadership will revisit the outlook mid-quarter, with updated volume forecasts included.",
    "Risks that cannot be absorbed within budget will go to the steering group in writing.",
    "Each function must confirm its milestones and name an owner for every dependency.",
    "Dates are confirmed.",
  ]);
}

// ruled-table -----------------------------------------------------------------

const RULED_X = [56, 226, 336, 436];
const RULED_RULES = [220, 330, 430];
const RULED_HEADER = ["Item", "SKU", "Qty", "Unit price"];
const RULED_ROWS: readonly (readonly string[])[] = [
  ["Wireless keyboard", "WX-1001", "24", "$12.50"],
  ["USB-C charging cable", "WX-1002", "140", "$4.99"],
  ["Industrial desk lamp with\nadjustable arm", "WX-1003", "18", "$39.00"],
  ["Ergonomic mouse", "WX-1004", "52", "$21.75"],
  ["Laminated floor sign", "WX-1005", "9", "$8.20"],
  ["Stacking storage bin", "WX-1006", "36", "$15.40"],
];

function buildRuledTable(doc: Doc): void {
  doc.addPage();
  write(doc, "Inventory Summary", LEFT, 60, 16, "bold");
  const y = paragraph(doc, LEFT, 90, [
    "The table lists stock held at the main distribution centre on the last working day.",
    "Prices are current unit costs, and quantities were counted at the month-end stock check.",
  ]);

  const tableTop = y + 12;
  const rows: { cells: readonly string[]; weight: Weight }[] = [
    { cells: RULED_HEADER, weight: "bold" },
    ...RULED_ROWS.map((cells) => ({ cells, weight: "regular" as const })),
  ];
  let rowTop = tableTop;
  for (const row of rows) {
    const lines = Math.max(...row.cells.map((cell) => cell.split("\n").length));
    drawCells(doc, RULED_X, row.cells, rowTop + 5, 12, row.weight);
    rowTop += 20 + (lines - 1) * LINE;
    rule(doc, LEFT, rowTop, RIGHT, rowTop);
  }
  const tableBottom = rowTop;
  doc.lineWidth(0.75).rect(LEFT, tableTop, RIGHT - LEFT, tableBottom - tableTop).stroke();
  for (const x of RULED_RULES) {
    rule(doc, x, tableTop, x, tableBottom);
  }

  paragraph(doc, LEFT, tableBottom + 16, [
    "Items marked for review will be recounted before the next replenishment order is placed.",
    "Discrepancies above two percent are escalated to the inventory control team.",
  ]);
}

// borderless-table ------------------------------------------------------------

const REGION_X = [50, 220, 380];
const REGION_ROWS: readonly (readonly string[])[] = [
  ["Region", "Manager code", "Offices"],
  ["North", "NM-220", "12"],
  ["South", "SM-114", "9"],
  ["East", "EM-307", "11"],
  ["West", "WM-053", "8"],
];
const QUARTER_X = [50, 170, 265, 360, 455];
const QUARTER_ROWS: readonly (readonly string[])[] = [
  ["Region", "Q1", "Q2", "Q3", "Q4"],
  ["North", "1,204", "1,318", "1,276", "1,402"],
  ["South", "986", "1,041", "1,097", "1,015"],
  ["East", "1,132", "1,167", "1,208", "1,254"],
  ["West", "874", "902", "938", "981"],
  ["Central", "655", "688", "701", "732"],
  ["Pacific", "1,310", "1,295", "1,342", "1,377"],
];

function buildBorderlessTable(doc: Doc): void {
  doc.addPage();
  paragraph(doc, LEFT, 60, [
    "This sheet summarises the regional team structure and the sales results for the year.",
    "Amounts are rounded to the nearest whole unit and are shown in thousands.",
  ]);
  let y = drawGrid(doc, REGION_X, REGION_ROWS, 110, 16, "regular");
  y = heading(doc, "Regional Sales by Quarter", 14, y + 30);
  y = drawGrid(doc, QUARTER_X, QUARTER_ROWS, y + 24, 16, "regular");
  paragraph(doc, LEFT, y + 24, [
    "Quarterly figures are preliminary until the regional controllers sign off the close.",
    "Revisions will be noted in the next version of this sheet.",
  ]);
}

// multi-page-table ------------------------------------------------------------

const LEDGER_X = [50, 140, 240, 450];
const LEDGER_HEADER = ["Date", "Reference", "Description", "Amount"];
const LEDGER_DESCRIPTIONS = [
  "Office supplies",
  "Equipment repair",
  "Travel expenses",
  "Software licence",
  "Consulting fees",
  "Utility bill",
] as const;

/** Data row i (1-based): date cycles 01 to 28, reference TX-(1000+i), amount from i. */
function ledgerRow(i: number): string[] {
  const day = String(((i - 1) % 28) + 1).padStart(2, "0");
  const description = LEDGER_DESCRIPTIONS[i % LEDGER_DESCRIPTIONS.length] ?? "";
  const amount = ((i * 37) % 900) + 100;
  return [`2026-01-${day}`, `TX-${1000 + i}`, description, amount.toFixed(2)];
}

function ledgerRange(from: number, to: number): string[][] {
  const rows: string[][] = [];
  for (let i = from; i <= to; i++) {
    rows.push(ledgerRow(i));
  }
  return rows;
}

function buildMultiPageTable(doc: Doc): void {
  doc.addPage();
  write(doc, "Transaction Ledger", LEFT, 60, 16, "bold");
  paragraph(doc, LEFT, 90, [
    "The ledger lists every transaction posted to the operating account during the period.",
    "Amounts are shown in the reporting currency and include all approved adjustments.",
  ]);
  drawGrid(doc, LEDGER_X, [LEDGER_HEADER, ...ledgerRange(1, 30)], 130, 16, "bold");
  write(doc, "1", 295, 805, 9);

  doc.addPage();
  drawGrid(doc, LEDGER_X, ledgerRange(31, 70), 60, 16, "regular");
  write(doc, "2", 295, 805, 9);

  doc.addPage();
  const lastTop = drawGrid(doc, LEDGER_X, [LEDGER_HEADER, ...ledgerRange(71, 82)], 60, 16, "bold");
  paragraph(doc, LEFT, lastTop + 24, ["End of ledger."]);
  write(doc, "3", 295, 805, 9);
}

// two-column ------------------------------------------------------------------

const BACKGROUND_PARAGRAPHS: readonly (readonly string[])[] = [
  [
    "Layout analysis splits a page into visual regions.",
    "Each region gets a type such as text or table.",
    "Reading order matters for chunks that keep context.",
    "Column breaks, sidebars and captions add difficulty.",
    "Plain extraction often merges them into one flow.",
    "Parsers therefore need geometry as well as text.",
    "Good layout signals improve retrieval quality later.",
    "Errors here spread into every downstream answer.",
    "Small mistakes are costly.",
  ],
  [
    "Table detection is a separate and harder problem.",
    "Ruled tables carry explicit lines for guidance.",
    "Borderless tables rely on alignment and spacing.",
    "Their columns are inferred from text positions.",
    "Row boundaries are harder to recover reliably.",
    "Headers may repeat across pages in long tables.",
    "Cells that wrap onto a second line add more doubt.",
    "Parsers must keep such tables separate from prose.",
    "That keeps answers grounded.",
  ],
];

const METHOD_PARAGRAPHS: readonly (readonly string[])[] = [
  [
    "We built a fixture set of six synthetic documents.",
    "Each one covers one distinct layout pattern.",
    "All files are generated from a committed script.",
    "Fonts are limited to the built-in Helvetica set.",
    "Text is placed at explicit coordinates on each page.",
    "Tables use rules, spacing or repeated headers.",
    "A scanned page is simulated with a bitmap image.",
    "Expected output is compared byte for byte later.",
    "Results are then scored by hand.",
  ],
  [
    "Each parser run is compared with a stored answer.",
    "Differences in order or text count as failures.",
    "Column lines are checked against their baselines.",
    "Table cells are matched by position and header.",
    "Repeated headers must not appear as data rows.",
    "Scanned pages must fall back to a clear error.",
    "Encrypted files are rejected before any parsing.",
    "No external service sees the fixture content.",
    "Changes need a fresh snapshot review.",
  ],
];

function drawColumn(
  doc: Doc,
  x: number,
  title: string,
  paragraphs: readonly (readonly string[])[],
): void {
  let y = heading(doc, title, 12, 110, x);
  paragraphs.forEach((lines, index) => {
    y = paragraph(doc, x, index === 0 ? y : y + PARA_GAP, lines);
  });
}

function buildTwoColumn(doc: Doc): void {
  doc.addPage();
  write(doc, "Research Notes on Document Layout", LEFT, 60, 18, "bold");
  drawColumn(doc, LEFT, "Background", BACKGROUND_PARAGRAPHS);
  drawColumn(doc, 310, "Method", METHOD_PARAGRAPHS);
}

// scanned ---------------------------------------------------------------------

const SCAN_WIDTH = 248;
const SCAN_HEIGHT = 351;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Raw scanlines, each prefixed with filter byte 0: near-white page with dark text bars. */
function scanScanlines(): Uint8Array {
  const stride = 1 + SCAN_WIDTH;
  const raw = new Uint8Array(SCAN_HEIGHT * stride);
  for (let row = 0; row < SCAN_HEIGHT; row++) {
    raw.fill(245, row * stride + 1, (row + 1) * stride);
  }
  let bar = 0;
  for (let top = 12; top + 6 <= SCAN_HEIGHT; top += 18, bar++) {
    const end = 150 + ((bar * 37) % 75);
    for (let row = top; row < top + 6; row++) {
      raw.fill(40, row * stride + 1 + 24, row * stride + 1 + end);
    }
  }
  return raw;
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (const byte of data) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** zlib stream made of stored (uncompressed) deflate blocks, so no zlib version affects the bytes. */
function zlibStored(data: Uint8Array): Buffer {
  const parts: Buffer[] = [Buffer.from([0x78, 0x01])];
  let offset = 0;
  do {
    const length = Math.min(65535, data.length - offset);
    const header = Buffer.alloc(5);
    header[0] = offset + length >= data.length ? 1 : 0;
    header.writeUInt16LE(length, 1);
    header.writeUInt16LE(length ^ 0xffff, 3);
    parts.push(header, Buffer.from(data.subarray(offset, offset + length)));
    offset += length;
  } while (offset < data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(adler32(data), 0);
  parts.push(checksum);
  return Buffer.concat(parts);
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)]);
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body) >>> 0, 8 + data.length);
  return chunk;
}

function scanPng(): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(SCAN_WIDTH, 0);
  header.writeUInt32BE(SCAN_HEIGHT, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // grayscale
  header[10] = 0; // deflate
  header[11] = 0; // adaptive filtering
  header[12] = 0; // no interlace
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlibStored(scanScanlines())),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

function buildScanned(doc: Doc): void {
  doc.addPage();
  doc.image(scanPng(), 0, 0, { width: A4_WIDTH, height: A4_HEIGHT });
  write(doc, "Scan 001", 500, 20, 8);
}

// public API ------------------------------------------------------------------

const BUILDERS: Record<FixtureName, Builder> = {
  "text-report": buildTextReport,
  "ruled-table": buildRuledTable,
  "borderless-table": buildBorderlessTable,
  "multi-page-table": buildMultiPageTable,
  "two-column": buildTwoColumn,
  scanned: buildScanned,
};

export function makeFixturePdf(name: FixtureName): Promise<Uint8Array> {
  return renderPdf(BUILDERS[name]);
}

/** A one-page PDF with one line of text; not committed. */
export function makeEncryptedPdf(kind: "user" | "owner"): Promise<Uint8Array> {
  const security = kind === "user" ? { userPassword: "fixture" } : { ownerPassword: "fixture" };
  return renderPdf((doc) => {
    doc.addPage();
    write(doc, "Encrypted fixture line.", LEFT, 60, BODY_SIZE);
  }, security);
}

/** A white 8-bit grayscale PNG; not committed. */
export function makeGrayPng(width: number, height: number): Buffer {
  const raw = Buffer.alloc((width + 1) * height, 255);
  for (let row = 0; row < height; row += 1) raw[row * (width + 1)] = 0;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

/** One page per entry, each image over the whole page, with an optional line of text; not committed. */
/** A data URI used on several pages is stored once, as one shared image object. */
export function makeImagePdf(pages: (Buffer | string)[][], text?: string): Promise<Uint8Array> {
  return renderPdf((doc) => {
    for (const images of pages) {
      doc.addPage();
      for (const image of images) doc.image(image, 0, 0, { width: A4_WIDTH, height: A4_HEIGHT });
      if (text !== undefined) write(doc, text, LEFT, 20, 8);
    }
  });
}

/** A one-page PDF with `count` gray inline images in its content stream; not committed. */
export function makeInlineImagePdf(count: number, width: number, height: number): Uint8Array {
  const data = deflateSync(Buffer.alloc(width * height, 255));
  const image = Buffer.concat([
    Buffer.from(`q 595 0 0 842 0 0 cm BI /W ${width} /H ${height} /CS /G /BPC 8 /F /Fl /L ${data.length} ID `),
    data,
    Buffer.from(" EI Q\n"),
  ]);
  const content = deflateSync(Buffer.concat(Array.from({ length: count }, () => image)));
  const objects = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"),
    Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
    Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << >> >>"),
    Buffer.concat([
      Buffer.from(`<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`),
      content,
      Buffer.from("\nendstream"),
    ]),
  ];

  const parts = [Buffer.from("%PDF-1.7\n")];
  const offsets: number[] = [];
  let at = parts[0]!.length;
  objects.forEach((body, index) => {
    const object = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from("\nendobj\n")]);
    offsets.push(at);
    at += object.length;
    parts.push(object);
  });
  const entries = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  parts.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}` +
        `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`,
    ),
  );
  return new Uint8Array(Buffer.concat(parts));
}

/** pageCount A4 pages, each with a heading and 12 body lines; not committed. */
export function makePagedPdf(pageCount: number): Promise<Uint8Array> {
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    return Promise.reject(new RangeError("pageCount must be a positive integer"));
  }
  return renderPdf((doc) => {
    for (let page = 1; page <= pageCount; page++) {
      doc.addPage();
      write(doc, `Section ${page}`, LEFT, 60, 16, "bold");
      for (let line = 1; line <= 12; line++) {
        write(
          doc,
          `Line ${line} of page ${page}: the quick brown fox jumps over the lazy dog.`,
          LEFT,
          100 + line * 16,
          BODY_SIZE,
        );
      }
    }
  });
}

/** Writes the six fixtures as <name>.pdf into dir, creating it if needed. */
export async function writeFixtures(
  dir: URL | string,
): Promise<{ name: string; bytes: number }[]> {
  const folder = typeof dir === "string" ? dir : fileURLToPath(dir);
  await mkdir(folder, { recursive: true });
  const written: { name: string; bytes: number }[] = [];
  for (const name of FIXTURE_NAMES) {
    const bytes = await makeFixturePdf(name);
    await writeFile(join(folder, `${name}.pdf`), bytes);
    written.push({ name, bytes: bytes.byteLength });
  }
  return written;
}
