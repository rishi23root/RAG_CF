import { expect, test } from "@playwright/test";
import { makeEncryptedPdf } from "../packages/rag/src/parse/testing/fixture-pdfs";
import { box, log } from "./chat-stream";
import { signUp } from "./sign-up";
import { storedZip } from "./stored-zip";

// The version-swap flow of SRS 7.5, against the real Worker with the local fakes (see playwright.config.ts).
// Answers are real: the local chat model quotes the first sentence of source [1], so each answer shows
// which version it came from through its chip. One sign-up covers the whole flow (5 per minute per IP).

const QUESTION = "How long is the notice period?";
// No Office converter exists locally, so a DOCX parse step retries with delays and stays processing.
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const docx = () =>
  storedZip({
    "[Content_Types].xml": "<Types/>",
    "word/document.xml": "<document><p>Notice period: 90 days.</p></document>",
  });

const tag = Math.random().toString(36).slice(2, 8);
const fileName = `notice-${tag}.txt`;
const txt = (text: string) => ({
  name: fileName,
  mimeType: "text/plain",
  buffer: Buffer.from(text),
});

test("replacing a document moves the header and every answer to the new version", async ({
  browser,
}, info) => {
  test.setTimeout(420_000);
  const context = await browser.newContext({ baseURL: info.project.use.baseURL });
  const page = await context.newPage();
  await signUp(page);
  // A second tab asks questions while the first tab watches the document.
  const chat = await context.newPage();

  // Chip names carry the version: "Source 1: <title>, version <n>".
  const chipFor = (version: number) =>
    log(chat).getByRole("button", { name: `Source 1: ${fileName}, version ${version}` });

  async function ask(question: string, version: number, count: number) {
    await box(chat).fill(question);
    await chat.getByRole("button", { name: "Ask" }).click();
    await expect(chipFor(version)).toHaveCount(count, { timeout: 60_000 });
  }

  await test.step("upload v1 and open it from the library", async () => {
    await page.goto("/documents");
    await expect(page.getByRole("heading", { name: "Your documents" })).toBeVisible();
    await page.getByLabel("Files to upload").setInputFiles(txt("Notice period: 30 days.\n"));
    const row = page.getByRole("row").filter({ hasText: fileName });
    await expect(row.getByText("Ready", { exact: true })).toBeVisible({ timeout: 60_000 });
    await page.getByRole("link", { name: fileName, exact: true }).click();
    await expect(page).toHaveURL(/\/documents\/[^/]+$/);
    await expect(page.getByRole("heading", { level: 1, name: fileName })).toBeVisible();
    await expect(page.getByText(/^v1 · updated/)).toBeVisible();
  });

  const documentId = new URL(page.url()).pathname.split("/").pop()!;

  await test.step("the first answer comes from v1", async () => {
    await chat.goto("/chat");
    await ask(QUESTION, 1, 1);
    await expect(log(chat)).toContainText("30 days");
  });

  await test.step("after v2 is ready, every answer comes from v2", async () => {
    await page.getByLabel("New version file").setInputFiles(txt("Notice period: 60 days.\n"));
    await expect(page.getByText(/^v2 · updated/)).toBeVisible({ timeout: 120_000 });
    for (let i = 1; i <= 5; i += 1) {
      await ask(QUESTION, 2, i);
    }
    await expect(log(chat)).toContainText("60 days");
  });

  await test.step("a broken replacement shows why and keeps answering from v2", async () => {
    await page.getByLabel("New version file").setInputFiles({
      name: `broken-${tag}.pdf`,
      mimeType: "application/pdf",
      // Fails at once, with no retries.
      buffer: Buffer.from(await makeEncryptedPdf("user")),
    });
    await expect(page.getByRole("alert").filter({ hasText: "New version failed" })).toHaveText(
      "New version failed: the PDF is password-protected. Still answering from v2.",
      { timeout: 120_000 },
    );
    await ask(QUESTION, 2, 6);
    await expect(log(chat)).toContainText("60 days");
  });

  await test.step("re-index makes v4 from the v2 file, and answers cite v4", async () => {
    await page.getByRole("button", { name: "Re-index" }).click();
    await expect(page.getByText(/^v4 · updated/)).toBeVisible({ timeout: 120_000 });
    const res = await page.request.get(`/api/documents/${documentId}/file`);
    expect(res.status()).toBe(200);
    expect(await res.text()).toContain("Notice period: 60 days.");
    await ask(QUESTION, 4, 1);
  });

  // Local dev returns an upload that succeeds only after its ingest, so the processing window is shown with a
  // version whose parse step retries (see DOCX above). It is last, so nothing has to wait for the retries to
  // end. The case of a version that is processing and then succeeds is covered by
  // apps/api/test/db/reindex.test.ts.
  await test.step("while a new version is processing, answers still come from v4", async () => {
    await page.getByLabel("New version file").setInputFiles({
      name: `${tag}.docx`,
      mimeType: DOCX,
      buffer: docx(),
    });
    const status = page.getByRole("status", { name: "Version status" });
    const processing = /Processing v5… \d+% Still answering from v4\./;
    await expect(status).toContainText(processing, { timeout: 60_000 });
    await ask(QUESTION, 4, 2);
    await expect(log(chat)).toContainText("60 days");
    await expect(log(chat)).not.toContainText("90 days");
    // The answer arrived while the new version was still processing: the window was really open.
    await expect(status).toContainText(processing);
  });

  await context.close();
});
