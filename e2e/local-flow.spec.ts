import { expect, test } from "@playwright/test";
import { box, log } from "./chat-stream";
import { signUp } from "./sign-up";

// Runs against `pnpm dev` (see local.config.ts). Nothing is faked: the answer comes from the local
// fake chat model, which answers with the first prose sentence of the cited source.
const SENTENCE = "The annual fee is payable in advance by every member each January.";
const QUESTION = "When is the annual fee payable in advance?";

test("upload, ask and open the cited source on the local stack", async ({ page, request }) => {
  // The whole flow waits on sign-up, ingestion and an answer: the default 30 s budget is too short.
  // Each step keeps its own wait.
  test.setTimeout(180_000);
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
});
