// Security headers for every Worker response, Express and Next.js alike (applied in apps/web/worker.ts).

// 'unsafe-inline' in script-src is deliberate: the Next.js App Router emits inline bootstrap scripts, and
// nonces would force every page to render dynamically (ADR-026). The only external hosts are Turnstile's.
const TURNSTILE = "https://challenges.cloudflare.com";

const CSP_DIRECTIVES = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' ${TURNSTILE}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  `frame-src ${TURNSTILE}`,
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "upgrade-insecure-requests",
];

export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": CSP_DIRECTIVES.join("; "),
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

/**
 * Returns the response with the security headers set (overwriting any existing value).
 * The body is passed on as it is, so a streamed answer still streams. A 101 (WebSocket upgrade)
 * response is returned unchanged, because its headers belong to the upgrade.
 */
export function withSecurityHeaders(response: Response): Response {
  if (response.status === 101) return response;
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    out.headers.set(name, value);
  }
  return out;
}
