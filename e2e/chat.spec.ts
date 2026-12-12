import { expect, test, type Cookie, type Locator, type Page } from "@playwright/test";
import {
  ask,
  box,
  citation,
  citations,
  done,
  fakeStream,
  log,
  openChat as openChatWith,
  push,
  sharedCookies,
  status,
  streamOpened,
  token,
  verdict,
  frame,
  type FakeWindow,
} from "./chat-stream";

// The sign-up limit is 5 per minute per IP, so the whole file shares one user.
let shared: Cookie[] = [];

test.beforeAll(async ({ browser }, info) => {
  shared = await sharedCookies(browser, info.project.use.baseURL);
});

const openChat = (page: Page, path?: string) => openChatWith(page, shared, path);
const chips = (page: Page) => page.getByRole("list", { name: "Documents searched" });

const uniqueTag = () => Math.random().toString(36).slice(2, 10);
const origin = (page: Page) => ({ Origin: new URL(page.url()).origin });

async function upload(page: Page, name: string) {
  const res = await page.request.post("/api/documents", {
    headers: { ...origin(page), "X-Filename": name, "Content-Type": "text/plain" },
    data: `notes ${name} ${Math.random()}`,
  });
  expect(res.ok()).toBe(true);
}

test("asks, streams the answer with its stages, and previews a citation", async ({ page }) => {
  await fakeStream(page);
  await openChat(page);
  await expect(page.getByText("Ask a question about your documents.")).toBeVisible();

  await ask(page, "What is the fee?");
  await expect(log(page).getByText("Sending your question…")).toBeVisible();
  await push(page, status("retrieving"));
  await expect(log(page).getByText("Searching your documents…")).toBeVisible();
  await push(page, status("reranking"));
  await expect(log(page).getByText("Ranking passages…")).toBeVisible();
  await push(page, status("answering"), token("The fee is "));
  await expect(log(page).getByText("The fee is")).toBeVisible();
  await expect(log(page).getByText("Writing the answer…")).toBeVisible();
  await expect(log(page).getByText("paid monthly")).toHaveCount(0);
  await expect(log(page).locator("article")).toHaveAttribute("aria-busy", "true");

  await push(page, token("20 and is paid monthly [1]."), citations(citation(1)));
  // Focus shows the preview; a click opens the source panel instead (see source-viewer.spec.ts).
  const chip = page.getByRole("button", { name: "Source 1: Handbook, version 3" });
  await chip.focus();
  const preview = page.getByRole("group", { name: "Preview of source 1" });
  await expect(preview).toBeVisible();

  // The preview stays open and the chip keeps focus while the answer goes on re-rendering.
  await push(page, token(" Always."), verdict({ status: "answered" }), done());
  await expect(log(page).getByText("Supported", { exact: true })).toBeVisible();
  await expect(log(page).getByText("Writing the answer…")).toHaveCount(0);
  await expect(log(page).locator("article")).toHaveAttribute("aria-busy", "false");
  await expect(page).toHaveURL(/\/chat\/[0-9A-Z]{26}$/);
  await expect(chip).toBeFocused();
  await expect(chip).toHaveAttribute("aria-expanded", "true");
  await expect(preview).toBeVisible();
  for (const text of ["Handbook", "v3", "p. 12", "Passage number 1 about the fee."]) {
    await expect(preview).toContainText(text);
  }
  if (process.env.E2E_SCREENSHOT) {
    await page.screenshot({ path: process.env.E2E_SCREENSHOT, fullPage: true });
  }

  await page.getByRole("link", { name: "New chat" }).click();
  await expect(page).toHaveURL(/\/chat$/);
  await expect(log(page).locator("article")).toHaveCount(0);
});

test("a refusal replaces the draft with passages that are not an answer", async ({ page }) => {
  await fakeStream(page);
  await openChat(page);
  await ask(page, "What is the moon made of?");
  await push(page, status("answering"), token("Draft claim about cheese."));
  await expect(log(page).getByText("Draft claim about cheese.")).toBeVisible();
  await push(
    page,
    citations(citation(1), citation(2, { pageEnd: 13 })),
    verdict({ status: "refused" }),
    done(),
  );
  await expect(log(page).getByText("Draft claim about cheese.")).toHaveCount(0);
  await expect(
    log(page).getByRole("heading", { name: "I couldn't find this in your documents." }),
  ).toBeVisible();
  await expect(
    log(page).getByRole("heading", { name: "Closest passages (not an answer)" }),
  ).toBeVisible();
  await expect(log(page).getByText("Passage number 1 about the fee.")).toBeVisible();
  await expect(log(page).getByText("Handbook · v3 · pp. 12–13")).toBeVisible();
  await expect(
    log(page).getByText("Try rephrasing, or check which documents are selected."),
  ).toBeVisible();
  await expect(log(page).getByText("Supported", { exact: true })).toHaveCount(0);

  await ask(page, "And the sun?", 2);
  await push(page, verdict({ status: "refused", reason: "unverified" }), done());
  await expect(
    log(page).getByRole("heading", {
      name: "I found related passages but couldn't verify an answer.",
    }),
  ).toBeVisible();
});

test("a partial answer marks only the listed sentences", async ({ page }) => {
  await fakeStream(page);
  await openChat(page);
  await ask(page, "Tell me about the fee.");
  await push(page, status("answering"), token("First attempt [1]."), citations(citation(1)));
  await expect(log(page).getByText("First attempt")).toBeVisible();
  // A second `answering` stage means the answer is regenerated: draft and sources are dropped.
  await push(page, status("answering"), token("The fee is 20 [1]. The sky is green."));
  await expect(log(page).getByText("First attempt")).toHaveCount(0);
  await expect(
    log(page).getByRole("button", { name: "Source 1: Handbook, version 3" }),
  ).toHaveCount(0);
  await push(
    page,
    citations(citation(1)),
    verdict({ status: "partial", unsupportedSentences: [1], lowConfidence: true }),
    done(),
  );
  const first = log(page).locator("article").nth(0);
  await expect(first.getByText("Partially supported")).toBeVisible();
  await expect(first.getByTitle("not verified")).toHaveText("not verified: The sky is green.");
  await expect(first.getByText("Based on weak matches; check the sources.")).toBeVisible();

  await ask(page, "Again?", 2);
  await push(
    page,
    token("Draft text."),
    citations(citation(1)),
    verdict({
      status: "partial",
      unsupportedSentences: [1],
      content: "- Alpha holds [1].\n- **Beta** may not.\n- Gamma holds [1].",
    }),
    done(),
  );
  const second = log(page).locator("article").nth(1);
  await expect(second.getByText("Draft text.")).toHaveCount(0);
  const marked = second.getByTitle("not verified");
  await expect(marked).toHaveText(["not verified: Beta", " may not."]);
  await expect(second.getByRole("button", { name: "Source 1: Handbook, version 3" })).toHaveCount(
    2,
  );
});

test("markup in an answer is not executed and shows no image or link", async ({ page }) => {
  await fakeStream(page);
  await openChat(page);
  await ask(page, "Show me.");
  await push(
    page,
    token(
      'Before <img src=x onerror="window.__xss=1">\n\n<img src=x onerror="window.__xss=1">\n\n',
    ),
    token("![a](x) [elsewhere](https://example.test/) after."),
    verdict({ status: "answered" }),
    done(),
  );
  await expect(log(page).getByText("elsewhere after.")).toBeVisible();
  await expect(log(page).locator("img")).toHaveCount(0);
  await expect(log(page).getByRole("link")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as FakeWindow).__xss)).toBeUndefined();
  // No citations, so no confidence label.
  await expect(log(page).getByText("Supported", { exact: true })).toHaveCount(0);
});

test("an error event and a cut stream show a message", async ({ page }) => {
  await fakeStream(page);
  await openChat(page);
  await ask(page, "One?");
  await push(
    page,
    token("Unverified draft."),
    frame("error", {
      error: { code: "LLM_FAILED", message: "The model is unavailable.", requestId: "req-sse" },
    }),
  );
  await expect(log(page).getByRole("alert")).toContainText("The model is unavailable.");
  await expect(log(page).getByRole("alert")).toContainText("Request id: req-sse");
  await expect(log(page).getByText("Unverified draft.")).toHaveCount(0);

  await ask(page, "Two?", 2);
  await push(page, status("retrieving"));
  await page.evaluate(() => (window as unknown as FakeWindow).__chat.close!());
  const last = log(page).locator("article").nth(1);
  await expect(last.getByRole("alert")).toContainText("The answer was cut off.");
  await expect(last).toHaveAttribute("aria-busy", "false");
  await expect(last.getByText("Searching your documents…")).toHaveCount(0);
});

test("a 429 shows a readable message with the request id", async ({ page }) => {
  let calls = 0;
  await page.route("**/api/chat/*/messages", (route) =>
    ++calls === 1
      ? route.fulfill({
          status: 429,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "RATE_LIMITED", message: "Slow down a little.", requestId: "req-429" },
          }),
        })
      : route.fulfill({ status: 429, body: "" }),
  );
  await openChat(page);
  await box(page).fill("One?");
  await box(page).press("Enter");
  await expect(log(page).getByRole("alert")).toContainText("Slow down a little.");
  await expect(log(page).getByRole("alert")).toContainText("Request id: req-429");
  await box(page).fill("Two?");
  await box(page).press("Enter");
  await expect(
    log(page).getByText("Too many questions. Wait a minute and try again."),
  ).toBeVisible();
});

test("the scope chips show the saved scope after a reload", async ({ page }) => {
  // Two uploads, an answer, and two reloads. The chips stay "All documents" until the conversation loads.
  test.setTimeout(60_000);
  await fakeStream(page);
  await openChat(page);
  const tag = uniqueTag();
  const [one, two] = [`one-${tag}.txt`, `two-${tag}.txt`];
  await upload(page, one);
  await upload(page, two);
  await expect(chips(page)).toHaveText("All documents");

  await page.getByRole("button", { name: "Choose documents" }).click();
  await page.getByRole("checkbox", { name: one }).check();
  await expect(chips(page)).toContainText(one);
  await ask(page, "What do my notes say?");
  await push(page, done());
  await expect(page).toHaveURL(/\/chat\/[0-9A-Z]{26}$/);

  await page.reload();
  await expect(page.getByText("Loading the conversation…")).toHaveCount(0);
  await expect(chips(page).getByRole("listitem")).toHaveText([`${one}×`]);

  const saved = () => page.waitForResponse((r) => r.request().method() === "PATCH" && r.ok());
  await page.getByRole("button", { name: "Choose documents" }).click();
  let response = saved();
  await page.getByRole("checkbox", { name: two }).check();
  await response;
  response = saved();
  await page.getByRole("button", { name: `Remove ${one}` }).click();
  await response;
  await page.reload();
  await expect(page.getByText("Loading the conversation…")).toHaveCount(0);
  await expect(chips(page).getByRole("listitem")).toHaveText([`${two}×`]);
});

test("no more than 20 documents can be picked, and suggestions fill the box", async ({ page }) => {
  const items = Array.from({ length: 21 }, (_, i) => ({
    id: `d${i}`,
    title: `Paper ${i}.`,
    filename: `paper-${i}.txt`,
    mime: "text/plain",
    source: "upload",
    status: "ready",
    progress: 100,
    versionNo: 1,
    sizeBytes: 10,
    pageCount: null,
    hasActiveVersion: true,
    createdAt: 1,
    updatedAt: 1,
  }));
  await page.route("**/api/documents", (route) => route.fulfill({ json: { items } }));
  await page.route("**/api/documents/*", (route) =>
    route.fulfill({ json: { insights: { questions: ["What changed this year?"] } } }),
  );
  await openChat(page);

  await page.getByRole("button", { name: "What changed this year?" }).click();
  await expect(box(page)).toHaveValue("What changed this year?");

  await page.getByRole("button", { name: "Choose documents" }).click();
  for (let i = 0; i < 20; i++) {
    await page.getByRole("checkbox", { name: `Paper ${i}.` }).check();
  }
  await expect(page.getByRole("checkbox", { name: "Paper 20." })).toBeDisabled();
  await expect(page.getByRole("checkbox", { name: "Paper 0." })).toBeEnabled();
  await expect(page.getByText("You can pick up to 20 documents.")).toBeVisible();
});

async function tabTo(page: Page, target: Locator, key: "Tab" | "Shift+Tab" = "Tab") {
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press(key);
    if (await target.evaluate((el) => el === document.activeElement)) return;
  }
  await expect(target).toBeFocused();
}

test("ask, scope and citation chips work with the keyboard only", async ({ page }) => {
  await fakeStream(page);
  await openChat(page);
  const name = `kb-${uniqueTag()}.txt`;
  await upload(page, name);

  await tabTo(page, page.getByRole("button", { name: "Choose documents" }));
  await page.keyboard.press("Enter");
  const checkbox = page.getByRole("checkbox", { name });
  await expect(checkbox).toBeVisible();
  await tabTo(page, checkbox);
  await page.keyboard.press("Space");
  await expect(checkbox).toBeChecked();

  await tabTo(page, box(page));
  await page.keyboard.type("First line");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("second line");
  await page.keyboard.press("Enter");
  await streamOpened(page, 1);
  expect(await page.evaluate(() => (window as unknown as FakeWindow).__chat.questions)).toEqual([
    "First line\nsecond line",
  ]);
  await push(
    page,
    token("The fee is 20 [1]."),
    citations(citation(1, { source: "ocr" })),
    verdict({ status: "answered" }),
    done(),
  );

  const chip = page.getByRole("button", { name: "Source 1: Handbook, version 3" });
  await expect(chip).toBeVisible();
  await tabTo(page, chip, "Shift+Tab");
  const preview = page.getByRole("group", { name: "Preview of source 1" });
  await expect(preview).toContainText("OCR");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Handbook" });
  await expect(dialog).toBeVisible();
  await expect(preview).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  // Closing the panel returns focus to the chip, which previews again.
  await expect(chip).toBeFocused();
  await expect(preview).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);
  await expect(chip).toHaveAttribute("aria-expanded", "false");
});

test("history renders, and a conversation can be renamed and deleted", async ({ page }) => {
  const message = (id: string, role: string, extra: object) => ({
    id,
    role,
    content: "",
    status: "answered",
    citations: [],
    feedback: null,
    createdAt: 1,
    ...extra,
  });
  await page.route("**/api/conversations/01HISTORY", (route) =>
    route.fulfill({
      json: {
        conversation: {
          id: "01HISTORY",
          title: "Old",
          scope: { documentIds: ["gone"] },
          createdAt: 1,
          updatedAt: 1,
        },
        messages: [
          message("u1", "user", { content: "Moon?" }),
          message("a1", "assistant", {
            status: "refused",
            content: "I couldn't find this in your documents.",
            citations: [{ n: "bad" }, citation(1), citation(2), citation(3), citation(4)],
          }),
          message("a2", "assistant", { content: "The fee is 20 [1].", citations: [citation(1)] }),
          message("a3", "assistant", {
            status: "refused",
            content: "I found related passages but couldn't verify an answer.",
          }),
        ],
      },
    }),
  );
  await openChat(page, "/chat/01HISTORY");
  await expect(chips(page)).toContainText("Unavailable document");
  await expect(
    log(page).getByRole("heading", { name: "Closest passages (not an answer)" }),
  ).toBeVisible();
  await expect(log(page).getByRole("listitem")).toHaveCount(3);
  await expect(
    log(page).getByRole("button", { name: "Source 1: Handbook, version 3" }),
  ).toBeVisible();
  await expect(log(page).getByText("Supported", { exact: true })).toHaveCount(1);
  // The saved wording survives a reload (FR-41).
  await expect(
    log(page).getByRole("heading", {
      name: "I found related passages but couldn't verify an answer.",
    }),
  ).toBeVisible();

  const title = `Notes ${uniqueTag()}`;
  const headers = origin(page);
  const created = await page.request.post("/api/conversations", { headers, data: {} });
  const { id } = (await created.json()) as { id: string };
  await page.request.patch(`/api/conversations/${id}`, { headers, data: { title } });
  await openChat(page, `/chat/${id}`);
  await expect(page.getByRole("link", { name: title })).toHaveAttribute("aria-current", "page");

  const input = page.getByRole("textbox", { name: "Conversation title" });
  await page.getByRole("button", { name: `Rename ${title}` }).click();
  await input.fill("Not kept");
  await input.press("Escape");
  await expect(page.getByRole("link", { name: title })).toBeVisible();
  await page.getByRole("button", { name: `Rename ${title}` }).click();
  await input.fill(`${title} renamed`);
  await input.press("Enter");
  await expect(page.getByRole("link", { name: `${title} renamed` })).toBeVisible();

  page.once("dialog", (dialog) => {
    expect(dialog.message()).toContain(`${title} renamed`);
    void dialog.accept();
  });
  await page.getByRole("button", { name: `Delete ${title} renamed` }).click();
  await expect(page).toHaveURL(/\/chat$/);
  await expect(page.getByRole("link", { name: `${title} renamed` })).toHaveCount(0);

  await openChat(page, `/chat/${id}`);
  await expect(page.getByText("Conversation not found.")).toBeVisible();
});
