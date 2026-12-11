import { expect, test } from "@playwright/test";

const EMAIL = /[\w.+-]+@[\w-]+\.[a-z]{2,}/i;
const PHONE_VIEWPORT = { width: 375, height: 812 };

test.describe("landing page", () => {
  for (const [name, viewport] of [
    ["desktop", undefined],
    ["phone", PHONE_VIEWPORT],
  ] as const) {
    test(`h1 is visible and nothing scrolls sideways at ${name} width`, async ({ page }) => {
      if (viewport) await page.setViewportSize(viewport);
      await page.goto("/");
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      const { scrollWidth, clientWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    });
  }

  test("Tab moves from Sign up to Sign in", async ({ page }) => {
    await page.goto("/");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name: "Sign up" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name: "Sign in" })).toBeFocused();
  });

  test("Enter on Sign up opens the sign-up page", async ({ page }) => {
    await page.goto("/");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/sign-up$/);
  });

  test("Enter on Sign in opens the sign-in page", async ({ page }) => {
    await page.goto("/");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/sign-in$/);
  });

  test("Sign in is described by the reviewer hint", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("link", { name: "Sign in" })).toHaveAccessibleDescription(
      "Reviewers: use the demo login from the submission email.",
    );
  });

  test("loading / makes only same-origin requests", async ({ page, baseURL }) => {
    const origin = new URL(String(baseURL)).origin;
    const urls: string[] = [];
    page.on("request", (request) => urls.push(request.url()));
    await page.goto("/", { waitUntil: "networkidle" });
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      expect(new URL(url).origin).toBe(origin);
    }
  });

  test("the / response has no email address and no password word", async ({ page }) => {
    const response = await page.request.get("/");
    const body = await response.text();
    expect(body).not.toMatch(EMAIL);
    expect(body).not.toMatch(/password/i);
  });

  test("the landing page has no button", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("button")).toHaveCount(0);
  });
});
