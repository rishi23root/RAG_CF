import { env } from "cloudflare:workers";
import { z } from "zod";
import { getAuth } from "../routes/auth";

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const PASS_COOKIE = "docchat_turnstile";
const PASS_TTL_MS = 5 * 60 * 1000;
const SiteverifySchema = z.object({ success: z.boolean() }).passthrough();

export async function verifyTurnstileToken(token: string, ip?: string): Promise<boolean> {
  try {
    const form = new FormData();
    form.set("secret", env.TURNSTILE_SECRET_KEY);
    form.set("response", token);
    if (ip) form.set("remoteip", ip);
    const res = await fetch(SITEVERIFY_URL, { method: "POST", body: form, signal: AbortSignal.timeout(5000) });
    const parsed = SiteverifySchema.safeParse(await res.json());
    return parsed.success && parsed.data.success === true;
  } catch {
    return false;
  }
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sign(nonce: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(env.BETTER_AUTH_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(nonce))));
}

function constantTimeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < ea.length; i++) diff |= ea[i]! ^ (eb[i] ?? 0);
  return diff === 0;
}

/** Stores a single-use pass and returns the Set-Cookie header value for it. */
export async function issueTurnstilePass(): Promise<string> {
  const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const signature = await sign(nonce);
  const adapter = (await getAuth().$context).internalAdapter;
  await adapter.createVerificationValue({
    identifier: "turnstile-pass:" + nonce,
    value: "1",
    expiresAt: new Date(Date.now() + PASS_TTL_MS),
  });
  return `${PASS_COOKIE}=${nonce}.${signature}; HttpOnly; Secure; SameSite=Strict; Path=/api/auth; Max-Age=300`;
}

/** True once per valid, unexpired pass cookie; the pass is deleted by the check. */
export async function consumeTurnstilePass(headers: Headers | undefined): Promise<boolean> {
  const cookie = headers?.get("cookie");
  if (!cookie) return false;
  const raw = cookie
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(PASS_COOKIE + "="))
    ?.slice(PASS_COOKIE.length + 1);
  if (!raw) return false;
  const [nonce, signature, ...rest] = raw.split(".");
  if (!nonce || !signature || rest.length > 0) return false;
  if (!constantTimeEqual(signature, await sign(nonce))) return false;
  const adapter = (await getAuth().$context).internalAdapter;
  const row = await adapter.consumeVerificationValue("turnstile-pass:" + nonce);
  return row !== null;
}

