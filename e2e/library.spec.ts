import { expect, test, type Cookie, type Page, type Request } from "@playwright/test";
import { signUp } from "./sign-up";

// The sign-up limit is 5 per minute per IP, so most tests share one user. The upload limit is
// 10 per minute per user, so the test that sends 10 uploads signs up its own user.
let shared: Cookie[] = [];

test.beforeAll(async ({ browser }, info) => {
  const context = await browser.newContext({ baseURL: info.project.use.baseURL });
  await signUp(await context.newPage());
  shared = await context.cookies();
  await context.close();
});

async function useSharedUser(page: Page) {
  await page.context().addCookies(shared);
  await page.goto("/documents");
  await expect(page.getByRole("heading", { name: "Your documents" })).toBeVisible();
  // The list loads after hydration, so this also means the handlers are attached.
  await expect(page.getByText("Loading your documents…")).toHaveCount(0);
}

const isUpload = (req: Request) => req.method() === "POST" && req.url().endsWith("/api/documents");

function countUploads(page: Page): () => number {
  let n = 0;
  page.on("request", (req) => {
    if (isUpload(req)) n += 1;
  });
  return () => n;
}

const pdf = (name: string, tag: string) => ({
  name,
  mimeType: "application/pdf",
  buffer: Buffer.from(`%PDF-1.7\n% ${tag} ${Math.random()}\n`),
});
const txt = (name: string, tag: string) => ({
  name,
  mimeType: "text/plain",
  buffer: Buffer.from(`notes ${tag} ${Math.random()}`),
});

const uniqueTag = () => Math.random().toString(36).slice(2, 10);

// The picker is ignored while a batch runs, so wait for the button to be idle again.
async function pick(
  page: Page,
  files: Parameters<ReturnType<Page["getByLabel"]>["setInputFiles"]>[0],
) {
  const button = page.getByRole("button", { name: "Choose files" });
  await expect(button).not.toHaveAttribute("aria-disabled", "true", { timeout: 60_000 });
  await page.getByLabel("Files to upload").setInputFiles(files);
}

function summary(id: string, status: string, progress: number) {
  return {
    id,
    title: "report.pdf",
    filename: "report.pdf",
    mime: "application/pdf",
    source: "upload",
    status,
    progress,
    versionNo: 1,
    sizeBytes: 2048,
    pageCount: null,
    hasActiveVersion: status === "ready",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

test("empty state shows the upload hint", async ({ page }) => {
  await test.step("a new user has no documents", async () => {
    await signUp(page);
  });
  await expect(
    page.getByText("No documents yet. Drop files here or choose files to upload your first one."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Choose files" })).toBeVisible();
});

// Every ingest stage a row can show. The local fakes move rows on quickly, so the check accepts any of them.
const INGEST_STATUS = /^(Queued|Reading|Splitting|Embedding|Indexing|Finishing|Ready|Failed)$/;

test("uploading three files shows three rows, each with an ingest status", async ({ page }) => {
  await useSharedUser(page);
  const tag = uniqueTag();
  await pick(page, [
    pdf(`a-${tag}.pdf`, tag),
    txt(`notes-${tag}.txt`, tag),
    txt(`readme-${tag}.md`, tag),
  ]);
  const rows = page.getByRole("row").filter({ hasText: tag });
  await expect(rows).toHaveCount(3, { timeout: 30_000 });
  // The status badge is the span in the Status cell (the third column); the filter's options are not in the rows.
  const badges = rows.locator("td:nth-child(3) > span");
  await expect(badges).toHaveCount(3);
  for (let i = 0; i < 3; i++) {
    await expect(badges.nth(i)).toHaveText(INGEST_STATUS);
  }
});

test("re-picking a same-named file asks, and the choice decides the header", async ({ page }) => {
  await useSharedUser(page);
  const tag = uniqueTag();
  const name = `report-${tag}.pdf`;
  const dialog = page.getByRole("dialog", { name: `New version of "${name}"?` });

  await pick(page, [pdf(name, "first")]);
  await expect(page.getByRole("row").filter({ hasText: name })).toHaveCount(1, { timeout: 30_000 });

  const replaced = page.waitForRequest(isUpload);
  await pick(page, [pdf(name, "second")]);
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  const view = page.viewportSize();
  expect(box && view).toBeTruthy();
  expect(Math.abs(box!.x + box!.width / 2 - view!.width / 2)).toBeLessThan(4);
  expect(Math.abs(box!.y + box!.height / 2 - view!.height / 2)).toBeLessThan(4);
  await dialog.getByRole("button", { name: "New version" }).click();
  expect((await replaced).headers()["x-replace-document-id"]).toBeTruthy();
  await expect(dialog).toBeHidden();

  const separate = page.waitForRequest(isUpload);
  await pick(page, [pdf(name, "third")]);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Separate document" }).click();
  expect((await separate).headers()["x-replace-document-id"]).toBeUndefined();
});

test("skipping sends no request", async ({ page }) => {
  await useSharedUser(page);
  const tag = uniqueTag();
  const name = `skip-${tag}.pdf`;
  const uploads = countUploads(page);
  await pick(page, [pdf(name, "first")]);
  await expect(page.getByRole("row").filter({ hasText: name })).toHaveCount(1, { timeout: 30_000 });
  await pick(page, [pdf(name, "second")]);
  const dialog = page.getByRole("dialog", { name: `New version of "${name}"?` });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(uploads()).toBe(1);
});

test("refused files show messages and send no request for them", async ({
  browser,
  page,
}, info) => {
  test.setTimeout(300_000);
  // Its own user: ten accepted uploads would use up the shared user's per-minute upload limit.
  const context = await browser.newContext({ baseURL: info.project.use.baseURL });
  const own = await context.newPage();
  await signUp(own);
  await own.close();
  await page.context().addCookies(await context.cookies());
  await context.close();
  await page.goto("/documents");

  const tag = uniqueTag();
  const uploads = countUploads(page);
  const eleven = Array.from({ length: 11 }, (_, i) => txt(`n${i}-${tag}.txt`, `${i}`));
  await pick(page, eleven);
  await expect(page.getByText(`n10-${tag}.txt`)).toBeVisible({ timeout: 60_000 });
  await expect.poll(uploads, { timeout: 180_000 }).toBe(10);

  await pick(page, [
    {
      name: `big-${tag}.pdf`,
      mimeType: "application/pdf",
      buffer: Buffer.alloc(26 * 1024 * 1024, 0x61),
    },
    { name: `tool-${tag}.exe`, mimeType: "application/octet-stream", buffer: Buffer.from("MZ") },
  ]);
  await expect(page.getByText(`"big-${tag}.pdf" is too large`)).toBeVisible();
  await expect(page.getByText(`"tool-${tag}.exe" is not a supported type`)).toBeVisible();
  expect(uploads()).toBe(10);
});

test("a duplicate shows the message and links to the existing document", async ({ page }) => {
  await useSharedUser(page);
  await page.route("**/api/documents", (route) => {
    if (route.request().method() !== "POST") return route.continue();
    return route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "DUPLICATE",
          message: "You already have this file.",
          requestId: "r",
          documentId: "01DUP",
        },
      }),
    });
  });
  await pick(page, [txt("copy.txt", uniqueTag())]);
  await expect(page.getByText("copy.txt: You already have this file.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Show the existing document" })).toHaveAttribute(
    "href",
    "#document-01DUP",
  );
});

test("API errors 413, 415 and 429 read as messages", async ({ page }) => {
  await useSharedUser(page);
  const answers = [
    {
      status: 413,
      body: {
        code: "FILE_TOO_LARGE",
        message: "This file is too large. The limit is 25 MB per file.",
      },
    },
    {
      status: 415,
      body: { code: "UNSUPPORTED_TYPE", message: "This file type is not supported. Upload a PDF." },
    },
    { status: 429, body: null },
  ];
  let next = 0;
  await page.route("**/api/documents", (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const answer = answers[next++]!;
    return route.fulfill({
      status: answer.status,
      contentType: answer.body ? "application/json" : "text/plain",
      body: answer.body
        ? JSON.stringify({ error: { ...answer.body, requestId: "r" } })
        : "rate limited",
    });
  });
  const tag = uniqueTag();
  await pick(page, [txt(`a-${tag}.txt`, "1")]);
  await expect(
    page.getByText(`a-${tag}.txt: This file is too large. The limit is 25 MB per file.`),
  ).toBeVisible();
  await pick(page, [txt(`b-${tag}.txt`, "2")]);
  await expect(
    page.getByText(`b-${tag}.txt: This file type is not supported. Upload a PDF.`),
  ).toBeVisible();
  await pick(page, [txt(`c-${tag}.txt`, "3")]);
  await expect(
    page.getByText(`c-${tag}.txt: Too many uploads. Wait a minute and try again.`),
  ).toBeVisible();
});

test("status and progress update without a reload, and polling stops once ready", async ({
  page,
}) => {
  await useSharedUser(page);
  const steps = [
    [summary("01A", "parsing", 30)],
    [summary("01A", "embedding", 70)],
    [summary("01A", "ready", 100)],
  ];
  let gets = 0;
  await page.route("**/api/documents", (route) => {
    if (route.request().method() !== "GET") return route.continue();
    gets += 1;
    const step = steps[Math.min(gets - 1, steps.length - 1)]!;
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ items: step }),
    });
  });
  await page.reload();
  await expect(page.getByText("Reading", { exact: true })).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "report.pdf progress" })).toHaveAttribute(
    "value",
    "30",
  );
  await expect(page.getByText("Embedding", { exact: true })).toBeVisible({ timeout: 10_000 });
  // Scoped to the table: the Status filter has an option with the same text.
  await expect(page.getByRole("table").getByText("Ready", { exact: true })).toBeVisible({
    timeout: 10_000,
  });
  const settled = gets;
  await page.waitForTimeout(4500);
  expect(gets).toBe(settled);
});

test("a keyboard-only user can reach the picker and answer the prompt", async ({ page }) => {
  // Listen from the start: a chooser opened right after the first subscription can be missed.
  page.on("filechooser", () => {});
  await useSharedUser(page);
  const tag = uniqueTag();
  const name = `kb-${tag}.pdf`;
  const button = page.getByRole("button", { name: "Choose files" });
  for (let i = 0; i < 10 && !(await button.evaluate((el) => el === document.activeElement)); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(button).toBeFocused();

  const first = page.waitForEvent("filechooser");
  await page.keyboard.press("Enter");
  (await first).setFiles([pdf(name, "kb-1")]);
  await expect(page.getByRole("row").filter({ hasText: name })).toHaveCount(1, { timeout: 30_000 });

  await expect(button).not.toHaveAttribute("aria-disabled", "true", { timeout: 60_000 });
  const second = page.waitForEvent("filechooser");
  await button.focus();
  await page.keyboard.press("Enter");
  (await second).setFiles([pdf(name, "kb-2")]);
  const dialog = page.getByRole("dialog", { name: `New version of "${name}"?` });
  await expect(dialog).toBeVisible();
  const newVersion = dialog.getByRole("button", { name: "New version" });
  for (
    let i = 0;
    i < 5 && !(await newVersion.evaluate((el) => el === document.activeElement));
    i++
  ) {
    await page.keyboard.press("Tab");
  }
  await expect(newVersion).toBeFocused();
  const replaced = page.waitForRequest(isUpload);
  await page.keyboard.press("Enter");
  expect((await replaced).headers()["x-replace-document-id"]).toBeTruthy();
});

test("dropping files on the upload area sends the accepted ones and refuses the rest", async ({
  page,
}) => {
  await useSharedUser(page);
  const tag = uniqueTag();
  const uploads = countUploads(page);
  const dropped = await page.evaluateHandle(
    ({ tag }) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([`dropped ${tag}`], `drop-${tag}.txt`, { type: "text/plain" }));
      transfer.items.add(new File(["MZ"], `tool-${tag}.exe`, { type: "application/octet-stream" }));
      return transfer;
    },
    { tag },
  );
  const area = page.getByRole("region", { name: "Add documents" });
  await area.dispatchEvent("dragover", { dataTransfer: dropped });
  await area.dispatchEvent("drop", { dataTransfer: dropped });

  await expect(page.getByRole("row").filter({ hasText: `drop-${tag}.txt` })).toHaveCount(1, {
    timeout: 30_000,
  });
  await expect(page.getByText(`"tool-${tag}.exe" is not a supported type`)).toBeVisible();
  expect(uploads()).toBe(1);
});
