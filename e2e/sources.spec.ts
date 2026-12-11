import { expect, test, type Browser, type Cookie, type Page, type Route } from "@playwright/test";
import { signUp } from "./sign-up";

// The sign-up limit is 5 per minute per IP, so this file signs up two users (A and B) once, in beforeAll.
let userA: Cookie[] = [];
let userB: Cookie[] = [];

async function signUpCookies(browser: Browser, baseURL: string | undefined): Promise<Cookie[]> {
  const context = await browser.newContext({ baseURL });
  await signUp(await context.newPage());
  const cookies = await context.cookies();
  await context.close();
  return cookies;
}

test.beforeAll(async ({ browser }, info) => {
  userA = await signUpCookies(browser, info.project.use.baseURL);
  userB = await signUpCookies(browser, info.project.use.baseURL);
});

const EMPTY_TEXT = "No imported sources yet. Add a URL to import a web page.";
const NO_RECEIPT_TEXT = "The source was deleted. It had no documents, so there is no receipt.";

async function openSources(page: Page, cookies: Cookie[]) {
  await page.context().addCookies(cookies);
  await page.goto("/sources");
  await expect(page.getByRole("heading", { name: "Your sources" })).toBeVisible();
  // The list loads after hydration, so this also means the handlers are attached.
  await expect(page.getByText("Loading your sources…")).toHaveCount(0);
}

/** The card whose heading is the source name. */
function card(page: Page, name: string) {
  return page.getByRole("listitem").filter({
    has: page.getByRole("heading", { name, exact: true }),
  });
}

const addButton = (page: Page) => page.getByRole("button", { name: "Add source", exact: true });
const addDialog = (page: Page) => page.getByRole("dialog", { name: "Add source" });

async function addUrl(page: Page, url: string) {
  await addButton(page).click();
  const dialog = addDialog(page);
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Page URL").fill(url);
  await dialog.getByRole("button", { name: "Add source", exact: true }).click();
}

test("lists the Uploads source and shows the empty state", async ({ page }) => {
  await openSources(page, userA);
  await expect(page.getByRole("heading", { name: "Uploads", exact: true })).toBeVisible();
  await expect(page.getByText(EMPTY_TEXT)).toBeVisible();
});

test("the add dialog works from the keyboard, and Escape returns focus", async ({ page }) => {
  await openSources(page, userA);
  const add = addButton(page);
  for (let i = 0; i < 10 && !(await add.evaluate((el) => el === document.activeElement)); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(add).toBeFocused();
  await page.keyboard.press("Enter");

  const dialog = addDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Page URL")).toBeFocused();
  await expect(dialog.getByRole("radio", { name: "Crawl website" })).toBeDisabled();

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(add).toBeFocused();
});

test("a refused URL shows the server's reason in the dialog and adds no source", async ({
  page,
}) => {
  await openSources(page, userA);
  await addUrl(page, "ftp://example.com/file");
  const dialog = addDialog(page);
  await expect(dialog.getByRole("alert")).toContainText(
    "This address cannot be imported. Use a public http or https page.",
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(EMPTY_TEXT)).toBeVisible();
});

test("a URL that cannot be fetched ends in Error with a reason, and Sync now runs again", async ({
  page,
}) => {
  await openSources(page, userA);
  await addUrl(page, "https://docchat-e2e.invalid/");
  await expect(addDialog(page)).toBeHidden();

  const item = card(page, "docchat-e2e.invalid");
  await expect(item).toBeVisible();
  await expect(item.getByText("Error", { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(page.locator("[id^=source-error-]")).toHaveText(/\S/);

  const sync = page.waitForResponse(
    (res) => res.request().method() === "POST" && new URL(res.url()).pathname.endsWith("/sync"),
  );
  await item.getByRole("button", { name: "Sync docchat-e2e.invalid now" }).click();
  expect((await sync).status()).toBe(202);
  await expect(item.getByText("Error", { exact: true })).toBeVisible({ timeout: 60_000 });
});

test("a second user sees none of the first user's sources", async ({ page }) => {
  await openSources(page, userB);
  await expect(page.getByRole("heading", { name: "Uploads", exact: true })).toBeVisible();
  await expect(page.getByText(EMPTY_TEXT)).toBeVisible();
  await expect(card(page, "docchat-e2e.invalid")).toHaveCount(0);
});

test("deleting a source states its document count, then shows the receipts", async ({ page }) => {
  await openSources(page, userA);
  const item = card(page, "docchat-e2e.invalid");
  await expect(item).toBeVisible();

  await item.getByRole("button", { name: "Delete docchat-e2e.invalid" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete docchat-e2e.invalid?" });
  await expect(dialog).toContainText("0 documents");
  await dialog.getByRole("button", { name: "Delete source" }).click();

  await expect(dialog).toBeHidden();
  await expect(item).toHaveCount(0);
  await expect(page.getByText(NO_RECEIPT_TEXT)).toBeVisible();
});

test("sync status, sync now, delete and receipts work without a reload (mocked, 375 px)", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await openSources(page, userA);

  const PAGE_URL =
    "https://example.org/a-long-page-path-without-spaces-0123456789abcdefghijklmnopqrstuvwxyz/guide";
  const NAME =
    "example.org/a-long-page-path-without-spaces-0123456789abcdefghijklmnopqrstuvwxyz/guide";
  const RECEIPTS = [
    {
      id: "01RECEIPTAAAAAAAAAAAAAAAAAA",
      summary: "Deleted and verified: 2 stored files, 5 passages.",
    },
    { id: "01RECEIPTBBBBBBBBBBBBBBBBBB", summary: "Deleted and verified: 1 vector." },
  ];
  const T1 = Date.now() - 60_000;
  const T2 = Date.now();

  // The API is mocked for this test only. The fake list is what the page sees on its next read.
  const remote: FakeSource[] = [];
  await page.route("**/api/sources**", (route) => handleSources(route, remote, RECEIPTS));
  await page.route("**/api/receipts/**", (route) => {
    const id = new URL(route.request().url()).pathname.split("/").pop() ?? "";
    const receipt = RECEIPTS.find((r) => r.id === id);
    if (!receipt)
      return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        id,
        targetType: "source",
        targetId: "01SOURCEAAAAAAAAAAAAAAAAAA",
        status: "verified",
        counts: null,
        startedAt: T1,
        verifiedAt: T1,
        summary: receipt.summary,
      }),
    });
  });

  await addUrl(page, PAGE_URL);
  const item = card(page, NAME);
  await expect(item.locator('[data-slot="card"]')).toHaveCount(1);
  await expect(item.getByText("Syncing", { exact: true })).toBeVisible();
  remote[0]!.status = "idle";
  remote[0]!.lastSyncedAt = T1;
  await expect(item.getByText("Idle", { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
    .toBeLessThanOrEqual(0);

  // Keyboard only: Enter on Sync now must leave focus on that button while the sync runs.
  const syncNow = item.getByRole("button", { name: `Sync ${NAME} now` });
  await syncNow.focus();
  await page.keyboard.press("Enter");
  await expect(item.getByText("Syncing", { exact: true })).toBeVisible();
  await expect(syncNow).toBeFocused();
  remote[0]!.status = "idle";
  remote[0]!.lastSyncedAt = T2;
  await expect(item.getByText("Idle", { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(item.locator("time")).toHaveAttribute("datetime", new Date(T2).toISOString());

  remote[0]!.documentCount = 2;
  await item.getByRole("button", { name: `Delete ${NAME}` }).click();
  const dialog = page.getByRole("dialog", { name: `Delete ${NAME}?` });
  await expect(dialog).toContainText("2 documents");
  await dialog.getByRole("button", { name: "Delete source" }).click();

  await expect(dialog).toBeHidden();
  await expect(item).toHaveCount(0);
  for (const receipt of RECEIPTS) {
    await expect(page.getByText(receipt.summary)).toBeVisible();
  }
  // The removed Delete button held focus, so focus moves to the receipts heading.
  await expect(page.getByRole("heading", { name: "Deletion receipts" })).toBeFocused();
});

test("a failed delete that hid the source on the server shows it gone once the dialog closes", async ({
  page,
}) => {
  await openSources(page, userA);
  const NAME = "example.net/failed-delete";
  const remote: FakeSource[] = [
    {
      id: "01SOURCEFAILAAAAAAAAAAAAAA",
      url: "https://example.net/failed-delete",
      name: NAME,
      status: "idle",
      documentCount: 1,
      lastSyncedAt: null,
    },
  ];
  // The server removes the source, then reports a failure for the request.
  await page.route("**/api/sources**", (route) => {
    if (route.request().method() !== "DELETE") return handleSources(route, remote, []);
    remote.length = 0;
    return route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "INTERNAL", message: "The deletion could not finish.", requestId: "r" },
      }),
    });
  });
  await page.reload();

  const item = card(page, NAME);
  await expect(item).toBeVisible();
  await item.getByRole("button", { name: `Delete ${NAME}` }).click();
  const dialog = page.getByRole("dialog", { name: `Delete ${NAME}?` });
  await dialog.getByRole("button", { name: "Delete source" }).click();
  await expect(dialog.getByRole("alert")).toContainText("The deletion could not finish.");

  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(item).toHaveCount(0);
});

const SLOW_NAME = "example.net/slow-delete";

test("the delete button reads Deleting… while its request runs", async ({ page }) => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = () => resolve();
  });
  const remote: FakeSource[] = [
    {
      id: "01SOURCESLOWAAAAAAAAAAAAAA",
      url: "https://example.net/slow-delete",
      name: SLOW_NAME,
      status: "idle",
      documentCount: 0,
      lastSyncedAt: null,
    },
  ];
  await page.route("**/api/sources**", async (route) => {
    if (route.request().method() === "DELETE") await gate;
    return handleSources(route, remote, []);
  });
  await openSources(page, userA);

  const item = card(page, SLOW_NAME);
  await item.getByRole("button", { name: `Delete ${SLOW_NAME}` }).click();
  const dialog = page.getByRole("dialog", { name: `Delete ${SLOW_NAME}?` });
  await dialog.getByRole("button", { name: "Delete source" }).click();
  await expect(dialog.getByRole("button", { name: "Deleting…" })).toBeVisible();

  release();
  await expect(dialog).toBeHidden();
  await expect(item).toHaveCount(0);
});

test("the add dialog checks the URL before it sends anything", async ({ page }) => {
  let posts = 0;
  const remote: FakeSource[] = [];
  await page.route("**/api/sources**", (route) => {
    if (route.request().method() !== "POST") return handleSources(route, remote, []);
    // Counted and refused like the server, so a request that gets through shows up as a count, not a crash.
    posts += 1;
    return route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "VALIDATION",
          message: "url: Too small: expected string to have >=1 characters",
          requestId: "r",
        },
      }),
    });
  });
  await openSources(page, userA);

  await addButton(page).click();
  const dialog = addDialog(page);
  await dialog.getByRole("button", { name: "Add source", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Enter a page URL.");

  await dialog.getByLabel("Page URL").fill(`https://example.com/${"a".repeat(3000)}`);
  await dialog.getByRole("button", { name: "Add source", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(
    "This address is too long. Use a shorter one.",
  );
  expect(posts).toBe(0);
});

test("a failed Sync now refreshes the list, so a source gone on the server disappears", async ({
  page,
}) => {
  const NAME = "example.net/gone";
  const remote: FakeSource[] = [
    {
      id: "01SOURCEGONEAAAAAAAAAAAAAA",
      url: "https://example.net/gone",
      name: NAME,
      status: "idle",
      documentCount: 0,
      lastSyncedAt: null,
    },
  ];
  // The server removes the source and answers the sync with 404.
  await page.route("**/api/sources**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === "POST" && path.endsWith("/sync")) {
      remote.length = 0;
      return route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "NOT_FOUND", message: "Source not found.", requestId: "r" },
        }),
      });
    }
    return handleSources(route, remote, []);
  });
  await openSources(page, userA);

  const item = card(page, NAME);
  await expect(item).toBeVisible();
  await item.getByRole("button", { name: `Sync ${NAME} now` }).click();
  await expect(item).toHaveCount(0);
});

test("a failed receipt is polled until it is verified", async ({ page }) => {
  const NAME = "example.net/receipt";
  const remote: FakeSource[] = [
    {
      id: "01SOURCERECEIPTAAAAAAAAAAA",
      url: "https://example.net/receipt",
      name: NAME,
      status: "idle",
      documentCount: 1,
      lastSyncedAt: null,
    },
  ];
  await page.route("**/api/sources**", (route) =>
    handleSources(route, remote, [{ id: "01RECEIPTRETRYAAAAAAAAAAAA" }]),
  );
  let reads = 0;
  // The first read is failed; every read after it is verified.
  await page.route("**/api/receipts/**", (route) => {
    reads += 1;
    const failed = reads === 1;
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        id: "01RECEIPTRETRYAAAAAAAAAAAA",
        targetType: "source",
        targetId: "01SOURCERECEIPTAAAAAAAAAAA",
        status: failed ? "failed" : "verified",
        counts: null,
        startedAt: Date.now(),
        verifiedAt: failed ? null : Date.now(),
        summary: failed
          ? "Deletion could not be verified yet. It will be retried."
          : "Deleted and verified: 1 vector.",
      }),
    });
  });
  await openSources(page, userA);

  const item = card(page, NAME);
  await item.getByRole("button", { name: `Delete ${NAME}` }).click();
  const dialog = page.getByRole("dialog", { name: `Delete ${NAME}?` });
  await dialog.getByRole("button", { name: "Delete source" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Deleted and verified: 1 vector.")).toBeVisible({ timeout: 20_000 });
});

interface FakeSource {
  id: string;
  url: string;
  name: string;
  status: "idle" | "syncing";
  documentCount: number;
  lastSyncedAt: number | null;
}

/** Answers the sources API from `remote`. Creating or syncing makes the source "syncing" until the test says otherwise. */
async function handleSources(
  route: Route,
  remote: FakeSource[],
  receipts: { id: string }[],
): Promise<void> {
  const request = route.request();
  const path = new URL(request.url()).pathname;
  const method = request.method();
  const reply = (body: unknown, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

  if (path === "/api/sources" && method === "GET") {
    return reply({
      items: remote.map((s) => ({
        id: s.id,
        type: "url",
        name: s.name,
        url: s.url,
        status: s.status,
        autoSync: false,
        documentCount: s.documentCount,
        lastSyncedAt: s.lastSyncedAt,
        lastError: null,
        createdAt: 1,
      })),
    });
  }
  if (path === "/api/sources" && method === "POST") {
    const body = JSON.parse(request.postData() ?? "{}") as { url: string };
    const parsed = new URL(body.url);
    const id = `01SOURCE${String(remote.length + 1).padStart(18, "0")}`;
    remote.push({
      id,
      url: body.url,
      name: `${parsed.hostname}${parsed.pathname.replace(/\/$/, "")}`,
      status: "syncing",
      documentCount: 0,
      lastSyncedAt: null,
    });
    return reply({ sourceId: id }, 202);
  }

  const match = /^\/api\/sources\/([^/]+)(\/sync)?$/.exec(path);
  const source = match ? remote.find((s) => s.id === match[1]) : undefined;
  if (source && match?.[2] === "/sync" && method === "POST") {
    source.status = "syncing";
    return reply({ sourceId: source.id }, 202);
  }
  if (source && !match?.[2] && method === "DELETE") {
    remote.splice(remote.indexOf(source), 1);
    return reply({ receiptIds: receipts.map((r) => r.id) }, 202);
  }
  return route.continue();
}
