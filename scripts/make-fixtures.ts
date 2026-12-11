import { writeFile } from "node:fs/promises";
import PDFDocument from "pdfkit";
import { writeFixtures } from "../packages/rag/src/parse/testing/fixture-pdfs";

// ---- financial-report: 40 pages, a 3-page table with repeated headers, a borderless table on page 31 ----------
// Same settings as the fixture builders in packages/rag (reproducible bytes). Text is placed at top-left coordinates.

type Doc = PDFKit.PDFDocument;

const LEFT = 50;
const RIGHT = 545;
const BODY = 10;
const LINE = 14;
const PAGES = 40;
/** Pages of the 3-page table, and the page of the borderless table. */
const TABLE_FIRST = 20;
const TABLE_LAST = 22;
const BORDERLESS_PAGE = 31;
const TABLE_ROWS_PER_PAGE = 40;
const REGION_XS = [50, 170, 265, 360, 455];
const BORDERLESS_XS = [50, 200, 330, 450];
const REGION_HEADER = ["Region", "Q1", "Q2", "Q3", "Q4"];
const BORDERLESS_HEADER = ["Department", "Salaries", "Travel", "Software"];
const DEPARTMENTS = [
  "Finance",
  "Logistics",
  "Sales",
  "Engineering",
  "Support",
  "Operations",
  "People",
  "Estates",
];

/** Topics of the narrative pages, in page order. None is a region, a department or a table figure. */
const TOPICS = [
  "Staffing",
  "Procurement",
  "Premises",
  "Customers",
  "Suppliers",
  "Compliance",
  "Training",
  "Technology",
  "Brand",
  "Pricing",
  "Inventory",
  "Audit",
  "Insurance",
  "Partnerships",
  "Research",
  "Safety",
  "Quality",
  "Design",
  "Contracts",
  "Governance",
  "Taxation",
  "Treasury",
  "Hedging",
  "Leasing",
  "Sustainability",
  "Packaging",
  "Warehousing",
  "Shipping",
  "Recruitment",
  "Onboarding",
  "Licensing",
  "Forecasting",
  "Budgeting",
  "Reserves",
  "Pensions",
];

function renderFinancialReport(): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 0,
      compress: false,
      autoFirstPage: false,
      info: { CreationDate: new Date(0) },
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
      buildFinancialReport(doc);
      doc.end();
    } catch (error) {
      reject(error);
    }
  });
}

function text(doc: Doc, value: string, x: number, y: number, size: number, bold = false): void {
  doc
    .font(bold ? "Helvetica-Bold" : "Helvetica")
    .fontSize(size)
    .text(value, x, y, { lineBreak: false });
}

/** Writes each line at LINE spacing from `top`; returns the top of the line after the block. */
function paragraph(doc: Doc, top: number, lines: readonly string[]): number {
  lines.forEach((value, index) => text(doc, value, LEFT, top + index * LINE, BODY));
  return top + lines.length * LINE;
}

function rule(doc: Doc, y: number): void {
  doc.lineWidth(0.75).moveTo(LEFT, y).lineTo(RIGHT, y).stroke();
}

/** Thousands separators, as the tables print them. */
function comma(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Region table value: distinct for every (row, quarter) of the 120 rows, all in 10,000 to 99,999. */
function revenue(row: number, quarter: number): string {
  return comma(10000 + (((row * 4 + quarter) * 37 + 11) % 90000));
}

/** Department table value: distinct for the 24 cells, all in 1,000 to 9,999. */
function spend(row: number, column: number): string {
  return comma(1000 + (((row * 3 + column) * 29) % 9000));
}

/** Region row k, 0 to 119: the three named rows open pages 20, 21 and 22. */
function regionLabel(k: number): string {
  if (k === 0) return "Region Harbor";
  if (k === TABLE_ROWS_PER_PAGE) return "Region West";
  if (k === 2 * TABLE_ROWS_PER_PAGE) return "Region Falcon";
  return `Region Unit ${k}`;
}

/** One row of cells, each in its column; the header row is bold. */
function cellRow(
  doc: Doc,
  xs: readonly number[],
  cells: readonly string[],
  top: number,
  bold: boolean,
): void {
  xs.forEach((x, column) => text(doc, cells[column] ?? "", x, top, BODY, bold));
}

function regionPage(doc: Doc, page: number, headerTop: number): void {
  cellRow(doc, REGION_XS, REGION_HEADER, headerTop, true);
  rule(doc, headerTop + 13);
  const first = (page - TABLE_FIRST) * TABLE_ROWS_PER_PAGE;
  for (let i = 0; i < TABLE_ROWS_PER_PAGE; i += 1) {
    const k = first + i;
    const top = headerTop + 16 * (i + 1);
    cellRow(
      doc,
      REGION_XS,
      [regionLabel(k), revenue(k, 0), revenue(k, 1), revenue(k, 2), revenue(k, 3)],
      top,
      false,
    );
    rule(doc, top + 13);
  }
}

function narrativePage(doc: Doc, topic: string, index: number): void {
  const t = topic.toLowerCase();
  text(doc, `${topic} review`, LEFT, 70, 14, true);
  let y = paragraph(doc, 104, [
    `The ${topic} team met every month to check progress on ${t} plans.`,
    `Actions on ${t} were agreed with owners, and most of them are now closed.`,
    `Spending linked to ${t} stayed inside the limits approved earlier in the year.`,
  ]);
  y = paragraph(doc, y + 10, [
    `Further ${t} work will simplify approvals and shorten each review cycle.`,
    `Leaders will revisit the ${t} plan at the next planning session.`,
  ]);
  if (index % 2 === 1) {
    paragraph(doc, y + 10, [
      `Feedback on ${t} came from several sites, and the notes are filed with the plan.`,
    ]);
  }
}

function buildFinancialReport(doc: Doc): void {
  let narrative = 0;
  for (let page = 1; page <= PAGES; page += 1) {
    doc.addPage();
    if (page === 1) {
      text(doc, "Annual Financial Report", LEFT, 70, 20, true);
      text(doc, "Summary", LEFT, 110, 14, true);
      paragraph(doc, 140, [
        "This report sets out the year's outcomes, the main income and cost lines, and the plans for the year ahead.",
        "It summarises the decisions taken by the leadership team and the progress against the agreed priorities.",
        "Detailed notes follow for each area, with supporting tables where they are needed.",
      ]);
    } else if (page === TABLE_FIRST) {
      text(doc, "Quarterly Revenue by Region", LEFT, 60, 14, true);
      regionPage(doc, page, 90);
    } else if (page > TABLE_FIRST && page <= TABLE_LAST) {
      regionPage(doc, page, 60);
      if (page === TABLE_LAST) {
        paragraph(doc, 740, [
          "Figures are preliminary until the controllers confirm the quarter close.",
        ]);
      }
    } else if (page === BORDERLESS_PAGE) {
      text(doc, "Departmental Costs", LEFT, 70, 14, true);
      paragraph(doc, 100, [
        "Each department's budget is shown below, in whole currency units.",
        "The amounts cover pay, business trips and tools for the year.",
      ]);
      cellRow(doc, BORDERLESS_XS, BORDERLESS_HEADER, 150, true);
      DEPARTMENTS.forEach((department, row) => {
        const top = 150 + 16 * (row + 1);
        const cells = [department, spend(row, 0), spend(row, 1), spend(row, 2)];
        cellRow(doc, BORDERLESS_XS, cells, top, false);
      });
      paragraph(doc, 320, [
        "Figures are preliminary until the department heads sign off the year end.",
      ]);
    } else {
      const topic = TOPICS[narrative];
      if (topic === undefined) throw new Error("not enough narrative topics");
      narrativePage(doc, topic, narrative);
      narrative += 1;
    }
  }
}

const written = await writeFixtures(new URL("../fixtures/pdfs/", import.meta.url));
for (const file of written) {
  console.log(`${file.name}.pdf ${file.bytes} bytes`);
}

const financial = await renderFinancialReport();
await writeFile(new URL("../fixtures/pdfs/financial-report.pdf", import.meta.url), financial);
console.log(`financial-report.pdf ${financial.byteLength} bytes`);
