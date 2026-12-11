# ADR-026: Privacy hardening

**Status:** Accepted, 11 Dec 2026. T-25. SRS NFR-05, NFR-14, NFR-15, NFR-16, NFR-40, NFR-43.

## Context

NFR-05 (workspace isolation), NFR-14 and NFR-15 (private storage), NFR-40 and NFR-43 (logging and headers). The controls sit in the Worker entry, the logger, the scheduled handler and the config. T-25 closes the remaining gaps and adds a test for each claim.

## Decision

**(a) Logs.** `log()` is a zod strict schema. It throws on a key outside the allow-list and on a value over 200 characters, so a content leak fails in tests and never reaches a log. A raw workspace id is replaced by an 8-hex SHA-256 prefix (`workspaceHash`); callers keep passing `workspaceId`. Each API request writes one `http.request` line with the request id, method, route pattern (never the raw URL), workspace hash, status and duration. The request id is `cf-ray` when it is a short plain token, otherwise a new ULID. It is returned as `X-Request-Id` and in error bodies.

**(b) Security headers.** The Worker entry sets the security headers on every response. The CSP allows only `self` and Turnstile (`https://challenges.cloudflare.com`). `script-src` keeps `'unsafe-inline'`, because the Next.js App Router emits inline bootstrap scripts, and nonces would make every page dynamic. `'wasm-unsafe-eval'` and `worker-src blob:` are for the PDF viewer. Trade-off: inline-script XSS is mitigated by React escaping and sanitised Markdown (NFR-16), not by the CSP.

**(c) Chat answers survive a disconnect.** The chat route hands the answer to `waitUntil`, so an answer is saved after the client disconnects. Checked on the local Worker by cutting the client at 0.4 s and reading the saved answer.

**(d) Rate limits.** The existing bindings stay: sign-up 5/min/IP, sign-in 10/min/IP, upload and URL import 10/min/user with separate keys, chat 20/min/user. Each has a 429 test.

**(e) Expired auth rows.** The `*/15 * * * *` cron deletes expired `signin-failures:*` and `turnstile-pass:*` rows, 500 a run, after the deletion sweep. Other verification rows are never touched.

**(f) R2.** The bucket has no public access in config or scripts. A unit test checks the `wrangler.jsonc` bucket entries, the absence of an `r2.dev` URL and of a route that names the bucket, and that no script enables public access. The live check (`wrangler r2 bucket dev-url get`) needs credentials and is not run yet.

**(g) AI Gateway.** AI Gateway calls already send `collectLog: false` and `skipCache: true`.

## Consequences

- The deployed checks wait for deployment: the securityheaders.com grade and the live R2 check.
