import { expect, test } from "@playwright/test";
import { signUp } from "./sign-up";

const SESSION_COOKIE = "__Secure-better-auth.session_token";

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
