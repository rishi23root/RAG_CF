import type { Browser, Cookie, Page } from "@playwright/test";
import { signUp } from "./sign-up";

// The answer API is faked in the page: POST /api/chat/:id/messages returns a stream the test drives.
// Conversations and documents use the real API.

export type FakeChat = { questions: string[]; push?: (text: string) => void; close?: () => void };
export type FakeWindow = Window & { __chat: FakeChat; __xss?: number };

export async function fakeStream(page: Page) {
  await page.addInitScript(() => {
    const chat: FakeChat = { questions: [] };
    (window as unknown as FakeWindow).__chat = chat;
    const real = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = String(input);
      if (init?.method !== "POST" || !/\/api\/chat\/[^/]+\/messages$/.test(url)) {
        return real(input, init);
      }
      chat.questions.push((JSON.parse(String(init.body)) as { question: string }).question);
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          chat.push = (text) => controller.enqueue(encoder.encode(text));
          chat.close = () => controller.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    };
  });
}

export const frame = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
export const status = (stage: string) => frame("status", { stage });
export const token = (text: string) => frame("token", { text });
export const verdict = (data: object) => frame("verdict", data);
export const done = () => frame("done", { messageId: "m1" });
export const citations = (...list: object[]) => frame("citations", { citations: list });

export async function push(page: Page, ...frames: string[]) {
  await page.evaluate(
    (text) => (window as unknown as FakeWindow).__chat.push!(text),
    frames.join(""),
  );
}

export const citation = (n: number, extra: object = {}) => ({
  n,
  documentId: "doc",
  versionId: "ver",
  versionNo: 3,
  title: "Handbook",
  pageStart: 12,
  pageEnd: 12,
  chunkId: `chunk-${n}`,
  kind: "text",
  snippet: `Passage number ${n} about the fee.`,
  source: "text",
  ...extra,
});

export async function openChat(page: Page, cookies: Cookie[], path = "/chat") {
  await page.context().addCookies(cookies);
  // The list is fetched after hydration, so this also means the handlers are attached.
  const loaded = page.waitForResponse(
    (r) => r.url().endsWith("/api/conversations") && r.request().method() === "GET",
  );
  await page.goto(path);
  await loaded;
}

export const log = (page: Page) => page.getByRole("log", { name: "Conversation" });
export const box = (page: Page) => page.getByRole("textbox", { name: "Question" });

export async function streamOpened(page: Page, count: number) {
  await page.waitForFunction(
    (n) => (window as unknown as FakeWindow).__chat.questions.length === n,
    count,
  );
}

export async function ask(page: Page, question: string, count = 1) {
  await box(page).fill(question);
  await page.getByRole("button", { name: "Ask" }).click();
  await streamOpened(page, count);
}

// The sign-up limit is 5 per minute per IP, so the specs share one user. The config runs a single
// worker, so chat.spec.ts and source-viewer.spec.ts both get this module's one signed-up user.
let sharedUser: Promise<Cookie[]> | null = null;

/** Signs up the shared user once per worker and returns its cookies to every later caller. */
export function sharedCookies(browser: Browser, baseURL: string | undefined): Promise<Cookie[]> {
  sharedUser ??= (async () => {
    const context = await browser.newContext({ baseURL });
    await signUp(await context.newPage());
    const cookies = await context.cookies();
    await context.close();
    return cookies;
  })();
  return sharedUser;
}
