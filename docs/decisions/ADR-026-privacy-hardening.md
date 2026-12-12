# ADR-026: Privacy hardening

**Status:** Accepted, 11 Dec 2026. T-25. SRS NFR-03, NFR-05, NFR-06, NFR-09, NFR-14, NFR-15, NFR-16, NFR-40, NFR-43.

## Context

The privacy requirements are NFR-03 (R2 private, no public URL), NFR-05 (no content in logs), NFR-06 (AI zero retention, gateway logging off), NFR-09 (no third-party trackers or requests), NFR-14 (security headers), NFR-15 (rate limits), NFR-40 (structured logs with a workspace hash) and NFR-43 (generic errors with a request id). The controls sit in the Worker entry, the logger, the scheduled handler and the config. T-25 closes the remaining gaps and adds a test for each claim.

## Decision

**(a) Logs (NFR-05, NFR-40, NFR-43).** `log()` is a zod strict schema. It throws on a key outside the allow-list, on a string over 200 characters, and on a number that is `NaN` or `Infinity` (zod's `z.number()` rejects both). So a content leak fails in tests and never reaches a log. Call sites pass counts, scores and durations, and those are always finite. A raw workspace id is replaced by an 8-hex SHA-256 prefix (`workspaceHash`); callers keep passing `workspaceId`. Each API request writes one `http.request` line with the request id, method, route pattern (never the raw URL), workspace hash, status and duration. A request that no route matches, including a 429 from the auth rate limit, is logged with `route: "unmatched"`; its status tells it apart from a routed request. The request log catches its own errors, so a failed log write never fails a response. The request id is `cf-ray` when it is a short plain token, otherwise a new ULID. It is returned as `X-Request-Id` and in error bodies.

**(b) Security headers (NFR-14, NFR-09).** The Worker entry sets the security headers on every response. A response that already sets its own `Content-Security-Policy` keeps it: the user-file route sends `default-src 'none'; sandbox`. Otherwise the CSP allows only `self` and Turnstile (`https://challenges.cloudflare.com`); Turnstile is the one third-party origin, and no tracker is loaded (NFR-09). `script-src` keeps `'unsafe-inline'`, because the Next.js App Router emits inline bootstrap scripts, and nonces would make every page dynamic. `'wasm-unsafe-eval'` and `worker-src blob:` are for the PDF viewer. Trade-off: inline-script XSS is mitigated by React escaping and sanitised Markdown (NFR-16), not by the CSP.

HSTS is `max-age=86400` with no `includeSubDomains` until the custom domain is settled. A long HSTS cannot be undone by a revert, so the value stays short until the domain is fixed.

Limitation: static assets under `/_next/static` are served by Workers static assets before the Worker runs, so they do not get these headers. CSP matters on documents, and documents do get them. A `_headers` file is a possible follow-up.

**(c) Chat answers survive a disconnect.** The chat route hands the answer to `waitUntil`, so an answer is saved after the client disconnects. Evidence, stated exactly: on local workerd (`wrangler dev --local`), the answer was saved complete after the client was cut at 0.05 s (0 bytes received) and at 0.4 s, both with and without `waitUntil`. So local runs cannot show the need. `waitUntil` is kept because the Workers runtime does not promise work after the client disconnects. The Workers-pool test proves only that the answer is saved.

**(d) Rate limits (NFR-15).** The existing bindings stay: sign-up 5/min/IP, sign-in 10/min/IP, upload and URL import 10/min/user with separate keys, chat 20/min/user. Each has a 429 test.

**(e) Expired auth rows.** The `*/15 * * * *` cron deletes expired `signin-failures:*` and `turnstile-pass:*` rows, 500 a run. The sweep runs after the deletion sweep and also when the deletion sweep throws (`finally`). The identifier match uses prefix ranges, not `LIKE`, so it can use `verification_identifier_idx`; `LIKE` would scan the table every run. Identifiers that only share a prefix (for example `signin-failures` with no colon) and other verification rows, such as Better Auth's, are never touched.

**(f) R2 (NFR-03).** The bucket has no public access in config or scripts. A unit test checks the `wrangler.jsonc` bucket entries, the absence of an `r2.dev` URL and of a route that names the bucket, and that no script enables public access. The live check (`wrangler r2 bucket dev-url get`) needs credentials and is not run yet.

**(g) AI Gateway (NFR-06).** AI Gateway calls already send `collectLog: false` and `skipCache: true`.

## Not done in this change

The request id in the library and auth error messages is not yet set from the request log. It is tracked as issue #81.

## Consequences

- The deployed checks wait for deployment: the securityheaders.com grade and the live R2 check.
