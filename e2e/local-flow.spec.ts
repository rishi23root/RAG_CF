import { expect, test } from "@playwright/test";
import { box, log } from "./chat-stream";
import { signUp } from "./sign-up";

// Runs against `pnpm dev` (see local.config.ts). Nothing is faked: the answer comes from the local
// fake chat model, which answers with the first prose sentence of the cited source.
const SENTENCE = "The annual fee is payable in advance by every member each January.";
const QUESTION = "When is the annual fee payable in advance?";
// Words only the CSV has, so the table is the source the question finds.
const TABLE_CSV = "Pier,Departure,Ferry\nNorth Pier,06:10,Blue Line\nSouth Quay,18:45,Green Line\n";
const TABLE_QUESTION = "Which ferry leaves from the South Quay?";
const PAGE_HTML = "<!doctype html><html><body><h1>Harbor notes</h1><p>Lanterns are lit at dusk.</p></body></html>";

test("upload, ask and open the cited source on the local stack", async ({ page, request }) => {
  // The whole flow waits on sign-up, ingestion and an answer: the default 30 s budget is too short.
  // Each step keeps its own wait.
  test.setTimeout(240_000);
  await test.step("the API answers health", async () => {
    expect((await request.get("/api/health")).status()).toBe(200);
  });

  await test.step("a new user signs up", async () => {
    await signUp(page);
  });

  const name = `local-flow-${Math.random().toString(36).slice(2, 10)}.txt`;
  await test.step("a text file uploads and becomes ready", async () => {
    await page.getByLabel("Files to upload").setInputFiles({
      name,
      mimeType: "text/plain",
      buffer: Buffer.from(`${SENTENCE}\n`),
    });
    const row = page.getByRole("row").filter({ hasText: name });
    await expect(row).toContainText("Ready", { timeout: 120_000 });
  });

  await test.step("a question gets a grounded answer with a source", async () => {
    await page.goto("/chat");
    await expect(page.getByText("Ask a question about your documents.")).toBeVisible();
    await box(page).fill(QUESTION);
    await page.getByRole("button", { name: "Ask" }).click();
    const chip = page.getByRole("button", { name: /^Source 1:/ });
    await expect(chip).toBeVisible({ timeout: 120_000 });
    await expect(log(page).locator("article")).toContainText(SENTENCE);
    await chip.click();
  });

  await test.step("the source dialog highlights the cited sentence", async () => {
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("mark")).toHaveText(SENTENCE.replace(/\.$/, ""));
  });

  // Local conversion: a CSV and an HTML file reach Ready, and a question about the CSV cites it.
  const csvTitle = `local-csv-${Math.random().toString(36).slice(2, 10)}`;
  const htmlName = `local-html-${Math.random().toString(36).slice(2, 10)}.html`;
  await test.step("a CSV and an HTML file upload and become ready", async () => {
    await page.goto("/documents");
    await page.getByLabel("Files to upload").setInputFiles([
      { name: `${csvTitle}.csv`, mimeType: "text/csv", buffer: Buffer.from(TABLE_CSV) },
      { name: htmlName, mimeType: "text/html", buffer: Buffer.from(PAGE_HTML) },
    ]);
    for (const file of [`${csvTitle}.csv`, htmlName]) {
      await expect(page.getByRole("row").filter({ hasText: file })).toContainText("Ready", { timeout: 120_000 });
    }
  });

  await test.step("a question about the CSV cites that file", async () => {
    await page.goto("/chat");
    await box(page).fill(TABLE_QUESTION);
    await page.getByRole("button", { name: "Ask" }).click();
    const chip = page.getByRole("button", { name: new RegExp(`^Source \\d+: ${csvTitle}`) });
    await expect(chip).toBeVisible({ timeout: 120_000 });
  });
});
