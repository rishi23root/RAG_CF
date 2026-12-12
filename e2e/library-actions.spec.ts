import {
  expect,
  test,
  type APIRequestContext,
  type Cookie,
  type Page,
  type Request,
  type Response,
} from "@playwright/test";
import { makeEncryptedPdf } from "../packages/rag/src/parse/testing/fixture-pdfs";
import { box, log, sharedCookies } from "./chat-stream";
import { PASSWORD, signUp } from "./sign-up";

// Shares one signed-up user (the sign-up limit is 5 a minute). Only the other-user test signs up again.

const uniqueTag = () => Math.random().toString(36).slice(2, 10).padEnd(8, "0");
const origin = (page: Page) => ({ Origin: new URL(page.url()).origin });
// Padded so each file's size is exact, and the sizes do not follow the names.
const body = (tag: string, size: number) => `${tag} `.padEnd(size, "n");

type Item = { id: string; title: string; status: string; sizeBytes: number; source: string };

async function upload(page: Page, name: string, data: string): Promise<string> {
  const res = await page.request.post("/api/documents", {
    headers: { ...origin(page), "X-Filename": name, "Content-Type": "text/plain" },
    data,
  });
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { documentId: string }).documentId;
}

async function list(page: Page, query: string): Promise<Item[]> {
  const res = await page.request.get(`/api/documents?${query}`);
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { items: Item[] }).items;
}

test("the signed-in header links to Documents, Chat and Sources", async ({
  browser,
  page,
}, info) => {
  await page.context().addCookies(await sharedCookies(browser, info.project.use.baseURL));
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto("/documents");
  await expect(page.getByText("Loading your documents…")).toHaveCount(0);

  await expect(page.getByRole("link", { name: "RAG Chat", exact: true })).toHaveAttribute(
    "href",
    "/documents",
  );

  const nav = page.getByRole("navigation", { name: "Main" });
  const documents = nav.getByRole("link", { name: "Documents", exact: true });
  const chat = nav.getByRole("link", { name: "Chat", exact: true });
  const sources = nav.getByRole("link", { name: "Sources", exact: true });
  await expect(documents).toHaveAttribute("href", "/documents");
  await expect(chat).toHaveAttribute("href", "/chat");
  await expect(sources).toHaveAttribute("href", "/sources");
  await expect(documents).toHaveAttribute("aria-current", "page");
  await expect(chat).not.toHaveAttribute("aria-current");

  // The header wraps at a phone width instead of overflowing it.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  // Keyboard only: Tab to Chat, then Enter follows it.
  for (let i = 0; i < 10 && !(await chat.evaluate((el) => el === document.activeElement)); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(chat).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/chat(\/|$)/);
  await expect(chat).toHaveAttribute("aria-current", "page");
  await expect(documents).not.toHaveAttribute("aria-current");
});

test("GET /api/documents filters and sorts on the server", async ({ browser, page }, info) => {
  test.setTimeout(120_000);
  await page.context().addCookies(await sharedCookies(browser, info.project.use.baseURL));
  await page.goto("/documents");
  await expect(page.getByText("Loading your documents…")).toHaveCount(0);

  // Upload order is zeta, alpha, mid. Sizes are 300, 10 and 800, so size order differs from name order.
  const tag = uniqueTag();
  const zeta = await upload(page, `Zeta-${tag}.txt`, body(tag, 300));
  const alpha = await upload(page, `alpha-${tag}.txt`, body(tag, 10));
  const mid = await upload(page, `Mid-${tag}.txt`, body(tag, 800));

  await expect
    .poll(
      async () => {
        const items = await list(page, `q=${tag}`);
        return items.length === 3 && items.every((item) => item.status === "ready");
      },
      { timeout: 60_000 },
    )
    .toBe(true);

  await test.step("q matches the title case-insensitively", async () => {
    const hits = await list(page, `q=${encodeURIComponent(`ALPHA-${tag.toUpperCase()}`)}`);
    expect(hits.map((item) => item.id)).toEqual([alpha]);
    expect(await list(page, `q=${tag.toUpperCase()}`)).toHaveLength(3);
  });

  await test.step("sort=name orders by title, ignoring case", async () => {
    const items = await list(page, `q=${tag}&sort=name`);
    expect(items.map((item) => item.id)).toEqual([alpha, mid, zeta]);
  });

  await test.step("sort=size orders largest first", async () => {
    const items = await list(page, `q=${tag}&sort=size`);
    expect(items.map((item) => item.id)).toEqual([mid, zeta, alpha]);
  });

  await test.step("status filters by the document's status", async () => {
    expect(await list(page, `q=${tag}&status=failed`)).toEqual([]);
    expect(await list(page, `q=${tag}&status=ready`)).toHaveLength(3);
  });

  await test.step("source=url returns no uploads", async () => {
    expect(await list(page, `q=${tag}&source=url`)).toEqual([]);
  });

  await test.step("a bad value is a 400", async () => {
    const res = await page.request.get("/api/documents?sort=bogus");
    expect(res.status()).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("VALIDATION");
  });
});

test("q matches a title stored with decomposed characters", async ({ browser, page }, info) => {
  await page.context().addCookies(await sharedCookies(browser, info.project.use.baseURL));
  await page.goto("/documents");
  await expect(page.getByText("Loading your documents…")).toHaveCount(0);
  const tag = uniqueTag();
  // "n" + U+0303 (combining tilde) is the decomposed "ñ"; U+00F1 is the composed one.
  const fixture = await postDocument(
    page.request,
    new URL(page.url()).origin,
    `Piña-${tag}.txt`,
    "text/plain",
    body(tag, 60),
  );

  await test.step("the composed and the decomposed query both find it", async () => {
    const composed = await list(page, `q=${encodeURIComponent(`Piña-${tag}`)}`);
    expect(composed.map((item) => item.id)).toEqual([fixture.id]);
    const decomposed = await list(page, `q=${encodeURIComponent(`Piña-${tag}`)}`);
    expect(decomposed.map((item) => item.id)).toEqual([fixture.id]);
  });
});

test("another user sees none of these documents", async ({ browser, page }, info) => {
  await page.context().addCookies(await sharedCookies(browser, info.project.use.baseURL));
  await page.goto("/documents");
  await expect(page.getByText("Loading your documents…")).toHaveCount(0);
  const tag = uniqueTag();
  await upload(page, `Private-${tag}.txt`, body(tag, 40));
  expect(await list(page, `q=${tag}`)).toHaveLength(1);

  const context = await browser.newContext({ baseURL: info.project.use.baseURL });
  try {
    const other = await context.newPage();
    await signUp(other);
    const res = await other.request.get(`/api/documents?q=${tag}`);
    expect(res.ok()).toBe(true);
    expect(((await res.json()) as { items: Item[] }).items).toEqual([]);
  } finally {
    await context.close();
  }
});

test("a failed library load shows the request id", async ({ browser, page }, info) => {
  await page.context().addCookies(await sharedCookies(browser, info.project.use.baseURL));
  await page.route("**/api/documents", (route) => {
    if (route.request().method() !== "GET") return route.continue();
    return route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "INTERNAL", message: "Something went wrong.", requestId: "req-abc" },
      }),
    });
  });
  await page.goto("/documents");
  await expect(page.getByText("Something went wrong.", { exact: true })).toBeVisible();
  await expect(page.getByText("Request id: req-abc", { exact: true })).toBeVisible();
});

test("a rate-limited sign-up shows the request id", async ({ page }) => {
  await page.route("**/api/auth-ext/turnstile", (route) =>
    route.fulfill({
      status: 429,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "RATE_LIMITED", message: "Too many attempts.", requestId: "req-abc" },
      }),
    }),
  );
  await page.goto("/sign-up");
  const submit = page.getByRole("button", { name: "Create account" });
  await expect(submit).toBeEnabled({ timeout: 30_000 });
  await page.getByLabel("Email").fill(`limited-${uniqueTag()}@example.test`);
  await page.getByLabel("Password").fill(PASSWORD);
  await submit.click();
  await expect(
    page.getByText("Too many attempts. Wait a minute and try again.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Request id: req-abc", { exact: true })).toBeVisible();
});

test("a rate-limited sign-in shows the request id", async ({ page }) => {
  await page.route("**/api/auth/sign-in/email", (route) =>
    route.fulfill({
      status: 429,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "RATE_LIMITED", message: "x", requestId: "req-signin" },
      }),
    }),
  );
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(`limited-${uniqueTag()}@example.test`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByText("Too many attempts. Wait a minute and try again.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Request id: req-signin", { exact: true })).toBeVisible();
});

test("a failed row action names its document and shows the request id", async ({
  browser,
  page,
}, info) => {
  // Mocked list and action: no upload, so the upload limit is not spent.
  const title = `Row-${uniqueTag()}.txt`;
  const doc = {
    id: "row-action-doc",
    title,
    filename: title,
    mime: "text/plain",
    source: "upload",
    status: "ready",
    progress: 100,
    versionNo: 1,
    sizeBytes: 40,
    pageCount: null,
    hasActiveVersion: true,
    createdAt: 1,
    updatedAt: 1,
  };
  await page.route(
    (url) => url.pathname === "/api/documents",
    (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ items: [doc] }),
      });
    },
  );
  await page.route(
    (url) => /\/api\/documents\/[^/]+\/reindex$/.test(url.pathname),
    (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "INTERNAL",
            message: "The document could not be re-indexed.",
            requestId: "req-row",
          },
        }),
      }),
  );
  await openLibrary(page, await sharedCookies(browser, info.project.use.baseURL));
  await rowOf(page, title).getByRole("button", { name: `Re-index ${title}` }).click();

  const notice = page.getByRole("alert").filter({ hasText: "could not be re-indexed" });
  await expect(
    notice.getByText(`${title}: The document could not be re-indexed.`, { exact: true }),
  ).toBeVisible();
  await expect(notice.getByText("Request id: req-row", { exact: true })).toBeVisible();
});

// Controls, row actions and suggested questions. The fixtures are uploaded once for this block
// (4 uploads; the file stays under the 10 uploads a minute per user).

type Fixture = { id: string; title: string };
type Fixtures = { tag: string; zeta: Fixture; alpha: Fixture; mid: Fixture; broken: Fixture };

const isUpload = (req: Request) => req.method() === "POST" && req.url().endsWith("/api/documents");
const isChatPost = (req: Request) =>
  req.method() === "POST" && /\/api\/chat\/[^/]+\/messages$/.test(req.url());

function countRequests(page: Page, match: (req: Request) => boolean): () => number {
  let n = 0;
  page.on("request", (req) => {
    if (match(req)) n += 1;
  });
  return () => n;
}

async function postDocument(
  request: APIRequestContext,
  origin: string,
  name: string,
  mime: string,
  data: string | Buffer,
): Promise<Fixture> {
  // The server decodes X-Filename (decodeURIComponent), so a non-ASCII name must travel encoded.
  const send = () =>
    request.post("/api/documents", {
      headers: { Origin: origin, "X-Filename": encodeURIComponent(name), "Content-Type": mime },
      data,
    });
  let res = await send();
  // Uploads are limited per user per minute: wait out the window rather than fail the fixture.
  for (let i = 0; i < 4 && res.status() === 429; i++) {
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    res = await send();
  }
  expect(res.ok(), `upload answered ${res.status()}`).toBe(true);
  return { id: ((await res.json()) as { documentId: string }).documentId, title: name };
}

// Replace and re-index both spend the per-user upload limit (10 a minute), so a 429 is waited out and the action is tried again.
const UPLOAD_WINDOW_MS = 65_000;
const UPLOAD_TRIES = 4;

/** Runs a row action that the upload limit may refuse, and returns the answer of its last try. */
async function uploadAction(
  page: Page,
  isAnswer: (url: string) => boolean,
  act: () => Promise<void>,
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const answered = page.waitForResponse(
      (res) => res.request().method() === "POST" && isAnswer(res.url()),
      { timeout: 120_000 },
    );
    await act();
    const res = await answered;
    if (res.status() !== 429 || attempt === UPLOAD_TRIES) return res;
    await new Promise((resolve) => setTimeout(resolve, UPLOAD_WINDOW_MS));
  }
}

const padded = (text: string, size: number) => text.padEnd(size, " ");
const search = (page: Page) => page.getByRole("searchbox", { name: "Search by title" });
const control = (page: Page, name: string) => page.getByRole("combobox", { name });
// The first cell is the selection checkbox, so the title link is in the second cell's direct child; the row actions sit inside a wrapper.
const titlesInOrder = (page: Page) =>
  page.locator("tbody tr td:nth-child(2) > a").allTextContents();
const rowOf = (page: Page, title: string) => page.getByRole("row").filter({ hasText: title });

async function openLibrary(page: Page, cookies: Cookie[]) {
  await page.context().addCookies(cookies);
  await page.goto("/documents");
  await expect(page.getByText("Loading your documents…")).toHaveCount(0);
}

test.describe("controls, row actions and suggested questions", () => {
  let fx: Fixtures;

  test.beforeAll(async ({ browser }, info) => {
    // Local uploads finish only after their ingest, so four of them take a while.
    test.setTimeout(240_000);
    const baseURL = info.project.use.baseURL;
    const origin = new URL(String(baseURL)).origin;
    const tag = uniqueTag();
    const context = await browser.newContext({ baseURL });
    try {
      await context.addCookies(await sharedCookies(browser, baseURL));
      const api = context.request;
      // Sizes 300, 10 and 800 bytes: size order differs from name order.
      fx = {
        tag,
        zeta: await postDocument(
          api,
          origin,
          `Zeta-${tag}.txt`,
          "text/plain",
          padded(
            `Parking permits are issued to staff for the north lot. Visitors pay the hourly rate at the gate. ${tag}`,
            300,
          ),
        ),
        alpha: await postDocument(api, origin, `alpha-${tag}.txt`, "text/plain", padded(tag, 10)),
        mid: await postDocument(
          api,
          origin,
          `Mid-${tag}.txt`,
          "text/plain",
          padded(
            `Notice period for ${tag} is sixty days after written request. Refunds are issued within fourteen business days of approval.`,
            800,
          ),
        ),
        broken: await postDocument(
          api,
          origin,
          `broken-${tag}.pdf`,
          "application/pdf",
          Buffer.from(await makeEncryptedPdf("user")),
        ),
      };
    } finally {
      await context.close();
    }
  });

  test("search, status and source narrow the rows, and sort orders them", async ({
    browser,
    page,
  }, info) => {
    test.setTimeout(240_000);
    await openLibrary(page, await sharedCookies(browser, info.project.use.baseURL));
    const all = [fx.alpha.title, fx.broken.title, fx.mid.title, fx.zeta.title].sort();

    await search(page).fill(fx.tag.toUpperCase());
    await expect
      .poll(async () => (await titlesInOrder(page)).sort(), { timeout: 60_000 })
      .toEqual(all);
    // Filtered lists have no suggestions.
    await expect(page.getByRole("region", { name: "Suggested questions" })).toHaveCount(0);

    await control(page, "Status").selectOption("Failed");
    await expect.poll(() => titlesInOrder(page)).toEqual([fx.broken.title]);
    const failed = rowOf(page, fx.broken.title);
    await expect(failed.getByRole("button", { name: `Ask ${fx.broken.title}` })).toBeDisabled();
    await expect(
      failed.getByRole("button", { name: `Re-index ${fx.broken.title}` }),
    ).toBeDisabled();
    await expect(failed.getByRole("button", { name: `Replace ${fx.broken.title}` })).toBeEnabled();

    // Ready only: the three texts, once processed. The order is the default one, so compare as a set.
    await control(page, "Status").selectOption("Ready");
    await expect
      .poll(async () => (await titlesInOrder(page)).sort(), { timeout: 60_000 })
      .toEqual([fx.alpha.title, fx.mid.title, fx.zeta.title].sort());

    await control(page, "Sort by").selectOption("Name");
    await expect
      .poll(() => titlesInOrder(page))
      .toEqual([fx.alpha.title, fx.mid.title, fx.zeta.title]);
    await control(page, "Sort by").selectOption("Size");
    await expect
      .poll(() => titlesInOrder(page))
      .toEqual([fx.mid.title, fx.zeta.title, fx.alpha.title]);

    await control(page, "Status").selectOption("All statuses");
    await control(page, "Source").selectOption("URL");
    await expect(page.getByText("No documents match.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Clear filters" }).click();
    await expect(search(page)).toHaveValue("");
    await expect(rowOf(page, fx.zeta.title)).toHaveCount(1);
    await expect(page.getByText("No documents match.", { exact: true })).toHaveCount(0);
  });

  test("a failed filtered load keeps the rows, says so, and Try again shows the filtered list", async ({
    browser,
    page,
  }, info) => {
    await openLibrary(page, await sharedCookies(browser, info.project.use.baseURL));
    await expect(rowOf(page, fx.mid.title)).toHaveCount(1);

    let failing = true;
    await page.route(
      (url) => url.pathname === "/api/documents" && url.searchParams.has("q"),
      (route) => {
        if (!failing) return route.continue();
        return route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              code: "INTERNAL",
              message: "The list could not be filtered.",
              requestId: "req-filter",
            },
          }),
        });
      },
    );
    await search(page).fill(fx.zeta.title);
    const failure = page.getByRole("alert").filter({ hasText: "The list could not be filtered." });
    await expect(failure).toBeVisible();
    await expect(failure.getByText("Request id: req-filter", { exact: true })).toBeVisible();
    // The rows from before the change stay on screen.
    await expect(rowOf(page, fx.mid.title)).toHaveCount(1);

    failing = false;
    await failure.getByRole("button", { name: "Try again" }).click();
    await expect(failure).toHaveCount(0);
    await expect.poll(() => titlesInOrder(page)).toEqual([fx.zeta.title]);
  });

  test("View opens the document page", async ({ browser, page }, info) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await openLibrary(page, await sharedCookies(browser, info.project.use.baseURL));
    await search(page).fill(fx.zeta.title);
    const row = rowOf(page, fx.zeta.title);
    // At 1280 px the row actions share one line: View and Delete sit at the same height.
    const view = row.getByRole("link", { name: `View ${fx.zeta.title}` });
    const remove = row.getByRole("button", { name: `Delete ${fx.zeta.title}` });
    await expect(view).toBeVisible();
    const viewBox = await view.boundingBox();
    const deleteBox = await remove.boundingBox();
    if (!viewBox || !deleteBox) throw new Error("the View or Delete control has no box");
    expect(Math.abs(viewBox.y - deleteBox.y)).toBeLessThan(1);
    await view.click();
    await expect(page).toHaveURL(new RegExp(`/documents/${fx.zeta.id}$`));
    await expect(page.getByRole("heading", { name: fx.zeta.title })).toBeVisible();
  });

  test("Re-index on a row makes version 2", async ({ browser, page }, info) => {
    test.setTimeout(420_000);
    await openLibrary(page, await sharedCookies(browser, info.project.use.baseURL));
    await search(page).fill(fx.zeta.title);
    const row = rowOf(page, fx.zeta.title);
    const res = await uploadAction(
      page,
      (url) => /\/api\/documents\/[^/]+\/reindex$/.test(url),
      () => row.getByRole("button", { name: `Re-index ${fx.zeta.title}` }).click(),
    );
    expect(res.ok(), `re-index answered ${res.status()}`).toBe(true);
    await expect(row.getByText("v 2", { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(row.getByText("Ready", { exact: true })).toBeVisible({ timeout: 120_000 });
  });

  test("Replace on a row with a new text file makes the next version", async ({
    browser,
    page,
  }, info) => {
    test.setTimeout(420_000);
    await openLibrary(page, await sharedCookies(browser, info.project.use.baseURL));
    await search(page).fill(fx.mid.title);
    const row = rowOf(page, fx.mid.title);
    const res = await uploadAction(
      page,
      (url) => url.endsWith("/api/documents"),
      async () => {
        const chooser = page.waitForEvent("filechooser");
        await row.getByRole("button", { name: `Replace ${fx.mid.title}` }).click();
        await (
          await chooser
        ).setFiles({
          name: fx.mid.title,
          mimeType: "text/plain",
          buffer: Buffer.from(
            padded(
              `Notice period for ${fx.tag} is ninety days after written request. Refunds are issued within fourteen business days of approval.`,
              800,
            ),
          ),
        });
      },
    );
    expect(res.ok(), `upload answered ${res.status()}`).toBe(true);
    expect(res.request().headers()["x-replace-document-id"]).toBe(fx.mid.id);
    await expect(row.getByText("v 2", { exact: true })).toBeVisible({ timeout: 120_000 });
  });

  test("Ask on a row opens a chat scoped to that document and sends no question", async ({
    browser,
    page,
  }, info) => {
    await openLibrary(page, await sharedCookies(browser, info.project.use.baseURL));
    await search(page).fill(fx.alpha.title);
    const posts = countRequests(page, isChatPost);
    await rowOf(page, fx.alpha.title)
      .getByRole("button", { name: `Ask ${fx.alpha.title}` })
      .click();
    await expect(page).toHaveURL(/\/chat\/[^/]+$/);
    const chips = page.getByRole("list", { name: "Documents searched" });
    await expect(chips.getByRole("button", { name: `Remove ${fx.alpha.title}` })).toBeVisible();
    await expect(chips.getByRole("listitem")).toHaveCount(1);
    await expect(box(page)).toHaveValue("");
    expect(posts()).toBe(0);
  });

  test("the same-name prompt still finds a document that a filter hides", async ({
    browser,
    page,
  }, info) => {
    await openLibrary(page, await sharedCookies(browser, info.project.use.baseURL));
    await search(page).fill(fx.tag);
    await control(page, "Status").selectOption("Failed");
    // The ready document is hidden by the filter.
    await expect.poll(() => titlesInOrder(page)).toEqual([fx.broken.title]);

    const uploads = countRequests(page, isUpload);
    await page.getByLabel("Files to upload").setInputFiles({
      name: fx.alpha.title,
      mimeType: "text/plain",
      buffer: Buffer.from("changed text"),
    });
    const dialog = page.getByRole("dialog", { name: `New version of "${fx.alpha.title}"?` });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Skip this file" }).click();
    await expect(dialog).toBeHidden();
    expect(uploads()).toBe(0);
  });

  test("a suggested question asks once, in a chat scoped to its document", async ({
    browser,
    page,
  }, info) => {
    test.setTimeout(300_000);
    await openLibrary(page, await sharedCookies(browser, info.project.use.baseURL));

    const panel = page.getByRole("region", { name: "Suggested questions" });
    await expect(panel).toBeVisible({ timeout: 120_000 });
    const suggestion = panel.getByRole("button").first();
    const question = ((await suggestion.textContent()) ?? "").trim();

    // The document the question came from; the chat must be scoped to it.
    let owner: Fixture | null = null;
    for (const item of await list(page, "")) {
      const res = await page.request.get(`/api/documents/${encodeURIComponent(item.id)}`);
      const detail = (await res.json()) as {
        title: string;
        insights: { questions: string[] } | null;
      };
      if (detail.insights?.questions.includes(question))
        owner = { id: item.id, title: detail.title };
    }
    expect(owner).not.toBeNull();

    const posts = countRequests(page, isChatPost);
    await suggestion.click();
    await expect(page).toHaveURL(/\/chat\/[^/]+$/);
    const chips = page.getByRole("list", { name: "Documents searched" });
    await expect(chips.getByRole("listitem")).toHaveCount(1);
    await expect(chips.getByRole("button", { name: `Remove ${owner!.title}` })).toBeVisible();

    const answer = log(page).locator("article");
    await expect(answer).toHaveAttribute("aria-busy", "false", { timeout: 120_000 });
    await expect(log(page).getByRole("button", { name: /^Source 1: / })).toBeVisible();
    expect(posts()).toBe(1);

    await page.reload();
    await expect(answer).toHaveAttribute("aria-busy", "false");
    expect(posts()).toBe(1);

    await page.goBack();
    await expect(page).toHaveURL(/\/documents$/);
    await page.goForward();
    await expect(page).toHaveURL(/\/chat\/[^/]+$/);
    await expect(answer).toHaveAttribute("aria-busy", "false");
    expect(posts()).toBe(1);

    // A crafted link with the question in its query asks nothing.
    const conversation = new URL(page.url()).pathname.split("/").pop() ?? "";
    const loaded = page.waitForResponse(
      (r) =>
        r.url().endsWith(`/api/conversations/${conversation}`) && r.request().method() === "GET",
    );
    await page.goto(`/chat/${conversation}?q=hello&question=hello`);
    await loaded;
    await expect(answer).toHaveAttribute("aria-busy", "false");
    expect(posts()).toBe(1);
  });
});

// Selection, deletion and "Ask about selected". Four fixtures are uploaded once for this block, after the
// blocks above have used their uploads, so the ten-a-minute upload limit is not reached.

type Deletable = { tag: string; solo: Fixture; pairA: Fixture; pairB: Fixture; owner: Fixture };

const isConversationPost = (req: Request) =>
  req.method() === "POST" && new URL(req.url()).pathname === "/api/conversations";
const selectRow = (page: Page, title: string) =>
  page.getByRole("checkbox", { name: `Select ${title}` });
const deleteDialog = (page: Page, name: string) => page.getByRole("dialog", { name });

let lastInsights = "";

/** The question list for one document, or none while its insights are not ready. */
async function questionsOf(page: Page, id: string): Promise<string[]> {
  const res = await page.request.get(`/api/documents/${encodeURIComponent(id)}`);
  const detail = (await res.json()) as { insights: { status: string; questions: string[] } | null };
  lastInsights = `detail ${res.status()}, insights ${detail.insights?.status ?? "none"}`;
  return detail.insights?.status === "ready" ? detail.insights.questions : [];
}

/** A ready-looking summary for the mocked list. Every field of DocumentSummarySchema is set. */
function mockDocument(i: number) {
  const at = 1_700_000_000_000 + i * 1000;
  return {
    id: `01${String(i).padStart(24, "0")}`,
    title: `Mock document ${String(i).padStart(2, "0")}`,
    filename: `mock-${i}.txt`,
    mime: "text/plain",
    source: "upload",
    status: "ready",
    progress: 100,
    versionNo: 1,
    sizeBytes: 100,
    pageCount: null,
    hasActiveVersion: true,
    createdAt: at,
    updatedAt: at,
  };
}

test("Select all with 21 documents disables Ask about selected and sends no conversation", async ({
  browser,
  page,
}, info) => {
  await page.context().addCookies(await sharedCookies(browser, info.project.use.baseURL));
  const items = Array.from({ length: 21 }, (_, i) => mockDocument(i));
  await page.route("**/api/documents", (route) => {
    if (route.request().method() !== "GET") return route.continue();
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ items }),
    });
  });
  const posts = countRequests(page, isConversationPost);
  await page.goto("/documents");
  const selectAll = page.getByRole("checkbox", { name: "Select all documents" });
  await expect(selectAll).toBeVisible();
  await selectAll.check();

  await expect(page.getByText("21 selected", { exact: true })).toBeVisible();
  const ask = page.getByRole("button", { name: "Ask about selected" });
  await expect(ask).toBeDisabled();
  const reason = "You can ask about up to 20 documents at once.";
  await expect(page.getByText(reason, { exact: true })).toBeVisible();
  await expect(ask).toHaveAccessibleDescription(reason);
  await expect(page.getByRole("button", { name: "Delete selected" })).toBeEnabled();
  expect(posts()).toBe(0);
});

test.describe("selection and deletion", () => {
  let fx: Deletable;

  test.beforeAll(async ({ browser }, info) => {
    test.setTimeout(240_000);
    const baseURL = info.project.use.baseURL;
    const origin = new URL(String(baseURL)).origin;
    const tag = uniqueTag();
    const context = await browser.newContext({ baseURL });
    try {
      await context.addCookies(await sharedCookies(browser, baseURL));
      const api = context.request;
      // Uploaded in this order, so the owner is the newest document: its suggested questions show first.
      const solo = await postDocument(
        api,
        origin,
        `Solo-${tag}.txt`,
        "text/plain",
        padded(`Visitor badges expire at the end of each week. ${tag}`, 200),
      );
      const pairA = await postDocument(
        api,
        origin,
        `PairA-${tag}.txt`,
        "text/plain",
        padded(`Mileage claims are repaid monthly once receipts are approved. ${tag}`, 300),
      );
      const pairB = await postDocument(
        api,
        origin,
        `PairB-${tag}.txt`,
        "text/plain",
        padded(`Training budgets reset in January for every team. ${tag}`, 300),
      );
      const owner = await postDocument(
        api,
        origin,
        `Owner-${tag}.txt`,
        "text/plain",
        // The text of the "zeta" fixture above: in local mode only that text gets insights that are ready.
        padded(
          `Parking permits are issued to staff for the north lot. Visitors pay the hourly rate at the gate. ${tag}`,
          300,
        ),
      );
      fx = { tag, solo, pairA, pairB, owner };
    } finally {
      await context.close();
    }
  });

  test("Ask about selected opens one chat with both documents", async ({ browser, page }, info) => {
    test.setTimeout(180_000);
    await openLibrary(page, await sharedCookies(browser, info.project.use.baseURL));
    await search(page).fill(fx.tag);
    await expect(
      rowOf(page, fx.pairA.title).getByRole("button", { name: `Ask ${fx.pairA.title}` }),
    ).toBeEnabled({ timeout: 120_000 });
    await expect(
      rowOf(page, fx.pairB.title).getByRole("button", { name: `Ask ${fx.pairB.title}` }),
    ).toBeEnabled({ timeout: 120_000 });

    await selectRow(page, fx.pairA.title).check();
    await selectRow(page, fx.pairB.title).check();
    await expect(page.getByText("2 selected", { exact: true })).toBeVisible();
    const posts = countRequests(page, isConversationPost);
    await page.getByRole("button", { name: "Ask about selected" }).click();
    await expect(page).toHaveURL(/\/chat\/[^/]+$/);
    const chips = page.getByRole("list", { name: "Documents searched" });
    await expect(chips.getByRole("listitem")).toHaveCount(2);
    await expect(chips.getByRole("button", { name: `Remove ${fx.pairA.title}` })).toBeVisible();
    await expect(chips.getByRole("button", { name: `Remove ${fx.pairB.title}` })).toBeVisible();
    expect(posts()).toBe(1);
  });

  test("two Ask clicks on different rows each create their own chat", async ({
    browser,
    page,
  }, info) => {
    await openLibrary(page, await sharedCookies(browser, info.project.use.baseURL));
    await search(page).fill(fx.tag);
    await expect(
      rowOf(page, fx.pairA.title).getByRole("button", { name: `Ask ${fx.pairA.title}` }),
    ).toBeEnabled({ timeout: 120_000 });

    // Hold each conversation request so the second click lands while the first is still in flight.
    await page.route("**/api/conversations", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return route.continue();
    });
    const scopes: string[][] = [];
    page.on("request", (req) => {
      if (!isConversationPost(req)) return;
      const body = req.postDataJSON() as { scope: { documentIds: string[] } };
      scopes.push(body.scope.documentIds);
    });
    await rowOf(page, fx.pairA.title)
      .getByRole("button", { name: `Ask ${fx.pairA.title}` })
      .click();
    await rowOf(page, fx.pairB.title)
      .getByRole("button", { name: `Ask ${fx.pairB.title}` })
      .click();
    await expect.poll(() => scopes.length).toBe(2);
    expect(scopes).toEqual(expect.arrayContaining([[fx.pairA.id], [fx.pairB.id]]));
  });

  test("row Delete names the document, Cancel keeps it, and Delete document removes it with a verified receipt", async ({
    browser,
    page,
  }, info) => {
    test.setTimeout(180_000);
    await openLibrary(page, await sharedCookies(browser, info.project.use.baseURL));
    await search(page).fill(fx.solo.title);
    await expect(
      rowOf(page, fx.solo.title).getByRole("button", { name: `Ask ${fx.solo.title}` }),
    ).toBeEnabled({ timeout: 120_000 });

    await rowOf(page, fx.solo.title)
      .getByRole("button", { name: `Delete ${fx.solo.title}` })
      .click();
    const dialog = deleteDialog(page, `Delete "${fx.solo.title}"?`);
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("stored file");
    await expect(dialog).toContainText("passages");
    await expect(dialog).toContainText("summary");
    await expect(dialog).toContainText("Chat answers that cite it are replaced with a notice.");
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await expect(rowOf(page, fx.solo.title)).toHaveCount(1);

    await rowOf(page, fx.solo.title)
      .getByRole("button", { name: `Delete ${fx.solo.title}` })
      .click();
    await dialog.getByRole("button", { name: "Delete document" }).click();
    // The refresh after a delete can take a moment; the row must be gone well before the receipt is verified.
    await expect(rowOf(page, fx.solo.title)).toHaveCount(0, { timeout: 15_000 });
    const receipts = page.getByRole("region", { name: "Deletion receipts" });
    await expect(receipts.getByText(/^Deleted and verified: 1 stored file/)).toBeVisible({
      timeout: 60_000,
    });
  });

  test("after a document with suggested questions is deleted, none of its questions show", async ({
    browser,
    page,
  }, info) => {
    test.setTimeout(300_000);
    await openLibrary(page, await sharedCookies(browser, info.project.use.baseURL));

    const panel = page.getByRole("region", { name: "Suggested questions" });
    // Insights are written a few seconds after a document turns ready: poll for up to two minutes.
    let questions: string[] = [];
    for (let i = 0; i < 60 && questions.length === 0; i++) {
      questions = await questionsOf(page, fx.owner.id);
      if (questions.length === 0) await page.waitForTimeout(2000);
    }
    expect(questions.length, `owner insights: ${lastInsights}`).toBeGreaterThan(0);
    const [question] = questions;
    await expect(panel.getByRole("button", { name: question, exact: true })).toBeVisible({
      timeout: 60_000,
    });

    await rowOf(page, fx.owner.title)
      .getByRole("button", { name: `Delete ${fx.owner.title}` })
      .click();
    await deleteDialog(page, `Delete "${fx.owner.title}"?`)
      .getByRole("button", { name: "Delete document" })
      .click();
    await expect(rowOf(page, fx.owner.title)).toHaveCount(0, { timeout: 15_000 });
    await expect(panel.getByRole("button", { name: question, exact: true })).toHaveCount(0);
  });

  test("Delete selected lists both titles, removes both rows, and shows two verified receipts", async ({
    browser,
    page,
  }, info) => {
    test.setTimeout(180_000);
    await openLibrary(page, await sharedCookies(browser, info.project.use.baseURL));
    await search(page).fill(fx.tag);
    await expect(selectRow(page, fx.pairA.title)).toBeVisible();

    // The keyboard selects the first document; the mouse selects the second.
    await selectRow(page, fx.pairA.title).focus();
    await page.keyboard.press("Space");
    await selectRow(page, fx.pairB.title).check();
    await expect(page.getByText("2 selected", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Delete selected" }).click();
    const dialog = deleteDialog(page, "Delete 2 documents?");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("listitem")).toHaveCount(2);
    await expect(dialog).toContainText(fx.pairA.title);
    await expect(dialog).toContainText(fx.pairB.title);
    await dialog.getByRole("button", { name: "Delete 2 documents" }).click();

    await expect(rowOf(page, fx.pairA.title)).toHaveCount(0, { timeout: 15_000 });
    await expect(rowOf(page, fx.pairB.title)).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByText("2 selected", { exact: true })).toHaveCount(0);
    const receipts = page.getByRole("region", { name: "Deletion receipts" });
    await expect(receipts.getByText(/^Deleted and verified/)).toHaveCount(2, { timeout: 60_000 });
  });
});

// The document page: details, insights, Ask and Delete. Two fixtures are uploaded once for this block.

/** A detail response for the mocked page: one ready version with the given insights (or none). */
function mockDetail(i: number, insights: unknown) {
  const doc = mockDocument(i);
  return {
    ...doc,
    versions: [
      {
        id: `version-${i}`,
        versionNo: 1,
        filename: doc.filename,
        status: "ready",
        progress: 100,
        pagesDone: 0,
        pageCount: null,
        sizeBytes: doc.sizeBytes,
        errorCode: null,
        createdAt: doc.createdAt,
        activatedAt: doc.createdAt,
      },
    ],
    warnings: [],
    insights,
  };
}

/** Opens the document page with its detail answered by a mock, so the insights state is known. */
async function openMockedDocument(
  page: Page,
  cookies: Cookie[],
  i: number,
  insights: unknown,
): Promise<string> {
  const detail = mockDetail(i, insights);
  await page.context().addCookies(cookies);
  await page.route(
    (url) => url.pathname === `/api/documents/${detail.id}`,
    (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(detail),
      });
    },
  );
  await page.goto(`/documents/${detail.id}`);
  return detail.id;
}

test.describe("the document page", () => {
  let fx: { tag: string; ready: Fixture; doomed: Fixture };

  test.beforeAll(async ({ browser }, info) => {
    test.setTimeout(240_000);
    const baseURL = info.project.use.baseURL;
    const origin = new URL(String(baseURL)).origin;
    const tag = uniqueTag();
    const context = await browser.newContext({ baseURL });
    try {
      await context.addCookies(await sharedCookies(browser, baseURL));
      const api = context.request;
      // The local fake writes insights from sentences of five or more words, so the text has three of them.
      fx = {
        tag,
        ready: await postDocument(
          api,
          origin,
          `Vouchers-${tag}.md`,
          "text/markdown",
          padded(
            `# Lunch vouchers\n\nLunch vouchers are issued to contractors every Monday morning. Vouchers expire at the end of each calendar month. Unused vouchers cannot be exchanged for cash. Reference ${tag}.`,
            2048,
          ),
        ),
        doomed: await postDocument(
          api,
          origin,
          `Doomed-${tag}.txt`,
          "text/plain",
          padded(
            `Temporary badges are cut at the front desk each morning. Badges must be returned on the last working day. ${tag}`,
            200,
          ),
        ),
      };
    } finally {
      await context.close();
    }
  });

  test("a ready document shows its summary, key facts and details", async ({
    browser,
    page,
  }, info) => {
    test.setTimeout(240_000);
    await page.context().addCookies(await sharedCookies(browser, info.project.use.baseURL));
    await page.goto(`/documents/${fx.ready.id}`);
    await expect(page.getByRole("heading", { level: 1, name: fx.ready.title })).toBeVisible();

    await expect(page.getByRole("region", { name: "Summary" })).toBeVisible({ timeout: 180_000 });
    await expect(page.getByRole("region", { name: "Key facts" })).toContainText(
      "Lunch vouchers are issued to contractors every Monday morning.",
    );
    await expect(page.getByRole("region", { name: "Outline" })).toContainText("Lunch vouchers");

    const details = page.locator('dl[aria-label="Document details"]');
    const pairs: Record<string, string> = await details.evaluate((list) =>
      Object.fromEntries(
        Array.from(list.querySelectorAll("dt"), (dt) => [
          dt.textContent?.trim() ?? "",
          dt.nextElementSibling?.textContent?.trim() ?? "",
        ]),
      ),
    );
    expect(pairs).toMatchObject({
      Pages: "—",
      Size: "2 KB",
      Type: "MD",
      Version: "v1",
      Source: "Upload",
    });
    expect(pairs.Uploaded).toMatch(/\d/);
  });

  test("a suggested question opens a chat scoped to the document and asks it once", async ({
    browser,
    page,
  }, info) => {
    test.setTimeout(300_000);
    await page.context().addCookies(await sharedCookies(browser, info.project.use.baseURL));
    await page.goto(`/documents/${fx.ready.id}`);

    const panel = page.getByRole("region", { name: "Suggested questions" });
    await expect(panel).toBeVisible({ timeout: 180_000 });
    const question = ((await panel.getByRole("button").first().textContent()) ?? "").trim();

    const posts = countRequests(page, isChatPost);
    await panel.getByRole("button", { name: question, exact: true }).click();
    await expect(page).toHaveURL(/\/chat\/[^/]+$/);
    const chips = page.getByRole("list", { name: "Documents searched" });
    await expect(chips.getByRole("listitem")).toHaveCount(1);
    await expect(chips.getByRole("button", { name: `Remove ${fx.ready.title}` })).toBeVisible();

    const answer = log(page).locator("article");
    await expect(answer).toHaveAttribute("aria-busy", "false", { timeout: 120_000 });
    expect(posts()).toBe(1);

    await page.reload();
    await expect(answer).toHaveAttribute("aria-busy", "false");
    expect(posts()).toBe(1);
  });

  test("Ask opens a chat scoped to the document and sends no question", async ({
    browser,
    page,
  }, info) => {
    await page.context().addCookies(await sharedCookies(browser, info.project.use.baseURL));
    await page.goto(`/documents/${fx.ready.id}`);
    const ask = page.getByRole("button", { name: "Ask", exact: true });
    await expect(ask).toBeEnabled({ timeout: 120_000 });

    const posts = countRequests(page, isChatPost);
    await ask.click();
    await expect(page).toHaveURL(/\/chat\/[^/]+$/);
    const chips = page.getByRole("list", { name: "Documents searched" });
    await expect(chips.getByRole("listitem")).toHaveCount(1);
    await expect(chips.getByRole("button", { name: `Remove ${fx.ready.title}` })).toBeVisible();
    await expect(box(page)).toHaveValue("");
    expect(posts()).toBe(0);
  });

  test("Delete on the document page names the document and ends in a verified receipt", async ({
    browser,
    page,
  }, info) => {
    test.setTimeout(180_000);
    await page.context().addCookies(await sharedCookies(browser, info.project.use.baseURL));
    await page.goto(`/documents/${fx.doomed.id}`);
    await expect(page.getByRole("button", { name: "Ask", exact: true })).toBeEnabled({
      timeout: 120_000,
    });

    await page.getByRole("button", { name: "Delete", exact: true }).click();
    const dialog = deleteDialog(page, `Delete "${fx.doomed.title}"?`);
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Delete document" }).click();

    const receipts = page.getByRole("region", { name: "Deletion receipts" });
    await expect(receipts.getByText(/^Deleted and verified: 1 stored file/)).toBeVisible({
      timeout: 60_000,
    });
    // The page now shows only the receipt: no "not available" alert, and no polling left to bring one back.
    await page.waitForTimeout(3000);
    await expect(
      page.getByText("This document is not available. Return to All documents.", { exact: true }),
    ).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(0);
    await expect(receipts.getByText(/^Deleted and verified: 1 stored file/)).toBeVisible();
  });

  test("failed insights say so, and no summary is shown", async ({ browser, page }, info) => {
    await openMockedDocument(page, await sharedCookies(browser, info.project.use.baseURL), 91, {
      status: "failed",
      summary: null,
      outline: [],
      keyFacts: [],
      questions: [],
    });
    await expect(
      page.getByText("We could not summarise this document. Re-index it, or replace the file.", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.getByRole("region", { name: "Summary" })).toHaveCount(0);
  });

  test("pending insights show that the summary is being prepared", async ({
    browser,
    page,
  }, info) => {
    await openMockedDocument(page, await sharedCookies(browser, info.project.use.baseURL), 92, {
      status: "pending",
      summary: null,
      outline: [],
      keyFacts: [],
      questions: [],
    });
    await expect(page.getByText("The summary is being prepared…", { exact: true })).toBeVisible();
  });

  test("a key fact with a page shows the page number", async ({ browser, page }, info) => {
    await openMockedDocument(page, await sharedCookies(browser, info.project.use.baseURL), 93, {
      status: "ready",
      summary: "Fees are reviewed once a year.",
      outline: [],
      keyFacts: [{ text: "The fee rises to 40 dollars in March.", page: 3, chunkId: "chunk-3" }],
      questions: [],
    });
    const facts = page.getByRole("region", { name: "Key facts" });
    await expect(facts).toContainText("The fee rises to 40 dollars in March.");
    await expect(facts.getByText("p. 3", { exact: true })).toBeVisible();
  });

  test("at 375 px the document page does not scroll sideways", async ({ browser, page }, info) => {
    await page.setViewportSize({ width: 375, height: 800 });
    const long = `Reference ${"A".repeat(90)} applies to every contractor.`;
    await openMockedDocument(page, await sharedCookies(browser, info.project.use.baseURL), 94, {
      status: "ready",
      summary: `Fees are reviewed once a year. ${long}`,
      outline: [
        { title: "Long heading that keeps going past the edge of a phone screen", page: 1 },
      ],
      keyFacts: [{ text: long, page: 12, chunkId: "chunk-12" }],
      questions: [],
    });
    await expect(page.getByRole("region", { name: "Key facts" })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
