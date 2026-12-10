import { expect, test, type Page } from "@playwright/test";

const SESSION_COOKIE = "__Secure-better-auth.session_token";
const PASSWORD = "correct-horse-12";

async function signUp(page: Page) {
  const email = `e2e-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;
  await page.goto("/sign-up");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  const submit = page.getByRole("button", { name: "Create account" });
  await expect(submit).toBeEnabled({ timeout: 30_000 }); // enabled once Turnstile produced a token
  await submit.click();
  await expect(page).toHaveURL(/\/documents$/);
  await expect(page.getByRole("heading", { name: "Your documents" })).toBeVisible();
}

test("sign-up creates a session and lands on documents", async ({ page, context }) => {
  await signUp(page);
  expect(await page.evaluate(() => localStorage.length)).toBe(0);
  const cookie = (await context.cookies()).find((c) => c.name === SESSION_COOKIE);
  expect(cookie).toBeDefined();
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.secure).toBe(true);
  expect(cookie?.sameSite).toBe("Lax");
  const daysAhead = ((cookie?.expires ?? 0) * 1000 - Date.now()) / 86_400_000;
  expect(daysAhead).toBeGreaterThan(6.9);
  expect(daysAhead).toBeLessThan(7.1);
});

test("a signed-out visit to documents redirects to sign-in", async ({ page }) => {
  await page.goto("/documents");
  await expect(page).toHaveURL(/\/sign-in$/);
});

test("sign-out returns to sign-in and protects documents again", async ({ page }) => {
  await signUp(page);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await page.goto("/documents");
  await expect(page).toHaveURL(/\/sign-in$/);
});
