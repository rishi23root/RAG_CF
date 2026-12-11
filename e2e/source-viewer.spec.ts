import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Cookie, type Page } from "@playwright/test";
import {
  ask,
  citation,
  citations,
  done,
  fakeStream,
  openChat,
  push,
  sharedCookies,
  token,
  verdict,
  type FakeWindow,
} from "./chat-stream";

// Real documents, chunks and files; only the chat answer is faked (see chat-stream.ts).
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const STATE = process.env.E2E_STATE ?? ".wrangler/state-12";
const SHOTS = process.env.E2E_SHOTS;
const shot = (name: string) => (SHOTS ? join(SHOTS, name) : undefined);

let shared: Cookie[] = [];
test.beforeAll(async ({ browser }, info) => {
  shared = await sharedCookies(browser, info.project.use.baseURL);
});

const uniqueTag = () => Math.random().toString(36).slice(2, 10);
const origin = (page: Page) => ({ Origin: new URL(page.url()).origin });
const sql = (value: string) => `'${value.replaceAll("'", "''")}'`;

type Uploaded = { documentId: string; versionId: string; versionNo: number };

async function upload(page: Page, name: string, type: string, body: Buffer): Promise<Uploaded> {
  const res = await page.request.post("/api/documents", {
    headers: {
      ...origin(page),
      "X-Filename": name,
      "X-Allow-Duplicate": "1",
      "Content-Type": type,
    },
    data: body,
  });
  expect(res.ok()).toBe(true);
  return (await res.json()) as Uploaded;
}

type Seed = {
  id: string;
  kind: "text" | "table" | "ocr";
  pageStart: number | null;
  pageEnd: number | null;
  text: string;
};

/** Marks the uploaded version ready and inserts its chunks (the parse workflow is not part of these tests). */
function seed(doc: Uploaded, chunks: Seed[], pageCount: number) {
  const lines = [
    `UPDATE document_versions SET status = 'ready', page_count = ${pageCount} WHERE id = ${sql(doc.versionId)};`,
    `UPDATE documents SET active_version_id = ${sql(doc.versionId)} WHERE id = ${sql(doc.documentId)};`,
    ...chunks.map(
      (c, ordinal) =>
        `INSERT INTO chunks (id, workspace_id, document_id, version_id, ordinal, kind, page_start, page_end, heading_path, text, token_count) ` +
        `SELECT ${sql(c.id)}, workspace_id, ${sql(doc.documentId)}, ${sql(doc.versionId)}, ${ordinal}, ${sql(c.kind)}, ` +
        `${c.pageStart ?? "NULL"}, ${c.pageEnd ?? "NULL"}, NULL, ${sql(c.text)}, 10 ` +
        `FROM documents WHERE id = ${sql(doc.documentId)};`,
    ),
  ];
  const file = test.info().outputPath("seed.sql");
  writeFileSync(file, lines.join("\n"));
  execFileSync(
    "pnpm",
    [
      "exec",
      "wrangler",
      "d1",
      "execute",
      "DB",
      "--local",
      "--persist-to",
      STATE,
      "-c",
      "wrangler.jsonc",
      "--file",
      file,
    ],
    { cwd: repoRoot, stdio: "pipe" },
  );
}

// Rows 43 to 47 of the ledger; the PDF has them on pages 1 to 2.
const LEDGER = [
  "| Date | Reference | Description | Amount |",
  "| --- | --- | --- | --- |",
  "| 2026-01-15 | TX-1043 | Equipment repair | 791.00 |",
  "| 2026-01-16 | TX-1044 | Travel expenses | 828.00 |",
  "| 2026-01-17 | TX-1045 | Software licence | 865.00 |",
  "| 2026-01-18 | TX-1046 | Consulting fees | 902.00 |",
  "| 2026-01-19 | TX-1047 | Utility bill | 939.00 |",
].join("\n");
const ROW_45 = "| 2026-01-17 | TX-1045 | Software licence | 865.00 |";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** A stored (uncompressed) zip with the given entries: the sniffer reads only the directory. */
function storedZip(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = Buffer.from(name);
    const data = Buffer.from(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    parts.push(local, nameBytes, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, central, end]);
}

const DOCX_TEXT = [
  "The annual fee is payable in advance.",
  "",
  "| Plan | Fee |",
  "| --- | --- |",
  "| Basic | 20 |",
  '| Plus | <img src=x onerror="window.__xss=1"> |',
  "",
  "<b>raw</b> text stays as text.",
].join("\n");

/** Asks one question and answers with a single citation [1]. */
async function answerWith(page: Page, cite: object) {
  await ask(page, "What does it say?");
  await push(
    page,
    token("The answer is here [1]."),
    citations(citation(1, cite)),
    verdict({ status: "answered" }),
    done(),
  );
  const built = citation(1, cite);
  return page.getByRole("button", { name: `Source 1: ${built.title}, version ${built.versionNo}` });
}

test("a table citation opens the cited PDF page with the row highlighted", async ({ page }) => {
  await fakeStream(page);
  await openChat(page, shared);
  const base = new URL(page.url()).origin;
  const foreign: string[] = [];
  page.on("request", (req) => {
    const url = req.url();
    if (url.startsWith("data:") || url.startsWith("blob:")) return;
    if (new URL(url).origin !== base) foreign.push(url);
  });
  const pdf = await upload(
    page,
    "multi-page-table.pdf",
    "application/pdf",
    readFileSync(join(repoRoot, "fixtures/pdfs/multi-page-table.pdf")),
  );
  const chunkId = `tbl-${uniqueTag()}`;
  seed(pdf, [{ id: chunkId, kind: "table", pageStart: 1, pageEnd: 3, text: LEDGER }], 3);

  const chip = await answerWith(page, {
    documentId: pdf.documentId,
    versionId: pdf.versionId,
    versionNo: pdf.versionNo,
    title: "Transaction Ledger",
    pageStart: 1,
    pageEnd: 3,
    chunkId,
    kind: "table",
    snippet: ROW_45,
  });
  // A short window: the highlight must be scrolled into view, not just rendered.
  await page.setViewportSize({ width: 1280, height: 400 });
  const worker = page.waitForEvent("worker");
  await chip.click();
  const dialog = page.getByRole("dialog", { name: "Transaction Ledger" });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".react-pdf__Page")).toHaveAttribute("data-page-number", "2", {
    timeout: 30_000,
  });
  const highlighted = (await dialog.locator(".textLayer mark").allTextContents()).join(" ");
  expect(highlighted).toContain("TX-1045");
  expect(highlighted).toContain("Software licence");
  expect(highlighted).not.toContain("TX-1044");
  expect(highlighted).not.toContain("TX-1046");
  await expect(dialog.locator("table")).toBeVisible();
  await expect(dialog.getByRole("link", { name: "Open document" })).toHaveAttribute(
    "href",
    new RegExp(`/api/documents/${pdf.documentId}/file#page=`),
  );
  expect(new URL((await worker).url()).origin).toBe(base);
  await expect(dialog.locator(".textLayer mark").first()).toBeInViewport();
  expect(foreign).toEqual([]);
  await page.setViewportSize({ width: 1280, height: 720 });
  // The table, the header and the page are seen from the top of the panel.
  await dialog.evaluate((el) => {
    el.scrollTop = 0;
  });
  if (shot("table-highlight.png")) {
    await page.screenshot({ path: shot("table-highlight.png"), fullPage: true });
  }
});

test("a DOCX citation shows the Markdown with the snippet highlighted and no markup run", async ({
  page,
}) => {
  await fakeStream(page);
  await openChat(page, shared);
  const docx = await upload(
    page,
    "handbook.docx",
    DOCX,
    storedZip({
      "[Content_Types].xml": "<Types/>",
      "word/document.xml": "<document/>",
    }),
  );
  const chunkId = `docx-${uniqueTag()}`;
  seed(docx, [{ id: chunkId, kind: "text", pageStart: null, pageEnd: null, text: DOCX_TEXT }], 1);

  const chip = await answerWith(page, {
    documentId: docx.documentId,
    versionId: docx.versionId,
    versionNo: docx.versionNo,
    title: "Handbook",
    pageStart: null,
    pageEnd: null,
    chunkId,
    kind: "text",
    snippet: "The annual fee is payable in advance.",
    source: "ocr",
  });
  await chip.click();
  const dialog = page.getByRole("dialog", { name: "Handbook" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("OCR", { exact: true })).toBeVisible();
  await expect(dialog.locator("table")).toBeVisible();
  // The highlight stops at the last letter: the sentence's full stop is not a kept character.
  await expect(dialog.locator("mark")).toHaveText("The annual fee is payable in advance");
  await expect(dialog.locator("img")).toHaveCount(0);
  await expect(dialog.locator("b")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as FakeWindow).__xss)).toBeUndefined();
  if (shot("docx-view.png")) await page.screenshot({ path: shot("docx-view.png"), fullPage: true });
});

test("a snippet that is not in the PDF text still shows the cited page", async ({ page }) => {
  await fakeStream(page);
  await openChat(page, shared);
  const pdf = await upload(
    page,
    "multi-page-table.pdf",
    "application/pdf",
    readFileSync(join(repoRoot, "fixtures/pdfs/multi-page-table.pdf")),
  );
  const chunkId = `miss-${uniqueTag()}`;
  seed(pdf, [{ id: chunkId, kind: "text", pageStart: 1, pageEnd: 3, text: "Ledger text." }], 3);
  const snippet = "This sentence is not in the document at all.";

  const chip = await answerWith(page, {
    documentId: pdf.documentId,
    versionId: pdf.versionId,
    versionNo: pdf.versionNo,
    title: "Transaction Ledger",
    pageStart: 1,
    pageEnd: 3,
    chunkId,
    kind: "text",
    snippet,
  });
  await chip.click();
  const dialog = page.getByRole("dialog", { name: "Transaction Ledger" });
  await expect(dialog.locator(".react-pdf__Page")).toHaveAttribute("data-page-number", "1", {
    timeout: 30_000,
  });
  await expect(dialog.getByText("Couldn't find the exact passage on this page.")).toBeVisible();
  await expect(dialog.locator("blockquote")).toHaveText(snippet);
  await expect(dialog.locator(".textLayer mark")).toHaveCount(0);
});

test("a citation to another version says so and never requests the file", async ({ page }) => {
  await fakeStream(page);
  await openChat(page, shared);
  const requests: string[] = [];
  page.on("request", (req) => requests.push(req.url()));
  const doc = await upload(page, `old-${uniqueTag()}.txt`, "text/plain", Buffer.from("Notes."));

  const chip = await answerWith(page, {
    documentId: doc.documentId,
    versionId: "not-the-current-version",
    versionNo: 1,
    title: "Handbook",
    pageStart: null,
    pageEnd: null,
    chunkId: "old-chunk",
    kind: "text",
    snippet: "The fee was 15 last year.",
  });
  await chip.click();
  const dialog = page.getByRole("dialog", { name: "Handbook" });
  await expect(dialog.getByText("This version has been replaced.")).toBeVisible();
  await expect(dialog.locator("blockquote")).toHaveText("The fee was 15 last year.");
  await expect(dialog.getByRole("link", { name: "Open document" })).toHaveCount(0);
  expect(requests.filter((url) => /\/api\/documents\/[^/]+\/(file|chunks\/)/.test(url))).toEqual(
    [],
  );
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test("the source is a full-width sheet that Escape closes, returning focus", async ({ page }) => {
    await fakeStream(page);
    await openChat(page, shared);
    const doc = await upload(page, `phone-${uniqueTag()}.txt`, "text/plain", Buffer.from("Notes."));
    const chunkId = `phone-${uniqueTag()}`;
    seed(doc, [{ id: chunkId, kind: "text", pageStart: null, pageEnd: null, text: DOCX_TEXT }], 1);
    const chip = await answerWith(page, {
      documentId: doc.documentId,
      versionId: doc.versionId,
      versionNo: doc.versionNo,
      title: "Handbook",
      pageStart: null,
      pageEnd: null,
      chunkId,
      kind: "text",
      snippet: "The annual fee is payable in advance.",
    });
    await chip.click();
    const dialog = page.getByRole("dialog", { name: "Handbook" });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("mark")).toBeVisible();
    expect(await dialog.evaluate((el) => el.matches(":modal"))).toBe(true);
    const box = await dialog.boundingBox();
    expect(box?.width).toBe(375);
    if (shot("sheet-375.png")) await page.screenshot({ path: shot("sheet-375.png") });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(chip).toBeFocused();
  });
});

test("on a desktop Escape closes the side panel and focus returns to the chip", async ({
  page,
}) => {
  await fakeStream(page);
  await openChat(page, shared);
  const doc = await upload(page, `desk-${uniqueTag()}.txt`, "text/plain", Buffer.from("Notes."));
  const chunkId = `desk-${uniqueTag()}`;
  seed(doc, [{ id: chunkId, kind: "text", pageStart: null, pageEnd: null, text: DOCX_TEXT }], 1);
  const chip = await answerWith(page, {
    documentId: doc.documentId,
    versionId: doc.versionId,
    versionNo: doc.versionNo,
    title: "Handbook",
    pageStart: null,
    pageEnd: null,
    chunkId,
    kind: "text",
    snippet: "The annual fee is payable in advance.",
  });
  await chip.click();
  const dialog = page.getByRole("dialog", { name: "Handbook" });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate((el) => el.matches(":modal"))).toBe(false);
  // The chat sits beside the panel, not under it, at desktop widths.
  for (const width of [1280, 1024]) {
    await page.setViewportSize({ width, height: 720 });
    const panel = await dialog.boundingBox();
    const question = await page.getByRole("textbox", { name: "Question" }).boundingBox();
    const ask = await page.getByRole("button", { name: "Ask" }).boundingBox();
    expect(panel && question && ask).toBeTruthy();
    expect(question!.x + question!.width).toBeLessThanOrEqual(panel!.x);
    expect(ask!.x + ask!.width).toBeLessThanOrEqual(panel!.x);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(chip).toBeFocused();
});

test("a web page citation shows its address and heading in the chip, the source panel and a refusal", async ({
  page,
}) => {
  await fakeStream(page);
  await openChat(page, shared);
  const doc = await upload(page, `web-${uniqueTag()}.txt`, "text/plain", Buffer.from("The monthly fee is 42 units."));
  const chunkId = `web-${uniqueTag()}`;
  seed(doc, [{ id: chunkId, kind: "text", pageStart: null, pageEnd: null, text: "The monthly fee is 42 units." }], 1);
  const cite = {
    documentId: doc.documentId,
    versionId: doc.versionId,
    versionNo: doc.versionNo,
    title: "Pricing",
    pageStart: null,
    pageEnd: null,
    chunkId,
    kind: "text",
    snippet: "The monthly fee is 42 units.",
    url: "https://docs.example.com/pricing",
    headingPath: "Guide > Pricing Schedule",
  };

  const chip = await answerWith(page, cite);
  await chip.hover();
  const preview = page.getByRole("group", { name: "Preview of source 1" });
  await expect(preview.getByRole("link", { name: cite.url })).toBeVisible();
  await expect(preview).toContainText(cite.headingPath);

  await chip.click();
  const dialog = page.getByRole("dialog", { name: "Pricing" });
  await expect(dialog.getByRole("link", { name: cite.url })).toBeVisible();
  await expect(dialog).toContainText(cite.headingPath);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await ask(page, "Is there a parking charge?", 2);
  await push(
    page,
    citations(citation(1, cite)),
    verdict({ status: "refused", content: "I couldn't find this in your documents." }),
    done(),
  );
  const closest = page.getByRole("heading", { name: "Closest passages (not an answer)" }).locator("..");
  await expect(closest.getByRole("link", { name: cite.url })).toBeVisible();
  await expect(closest).toContainText(cite.headingPath);
});
