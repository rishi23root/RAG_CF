# ADR-011: Auth, sessions and Turnstile

**Status:** Accepted, 10 Dec 2026. Issue #12 (T-06). SRS 3.1 (FR-01 to FR-05), 4.2 (NFR-13, NFR-15), 5.8.

## Decision

1. **Better Auth 1.7.30 on D1, natively.** `betterAuth({ database: <D1Database> })` uses Better Auth's built-in D1 dialect, so no adapter package is needed. The handle comes from `apps/api/src/db/auth-db.ts`, because ESLint allows `.DB` only inside `apps/api/src/db`. Ids are ULIDs (`advanced.database.generateId`). Cookies are always `Secure` (`useSecureCookies`), so the session cookie is `__Secure-better-auth.session_token`. Chromium accepts it on `http://localhost`. Better Auth's own in-memory rate limiter is off, and the Workers rate-limit bindings do the job instead.
2. **The workspace is created twice over.** A `user.create.after` database hook creates it, and the session middleware calls `getOrCreateWorkspaceForUser` (`INSERT … ON CONFLICT(owner_user_id) DO NOTHING`). D1 has no transaction around Better Auth's insert and our hook, so if the hook fails the user still gets exactly one workspace on the next request.
3. **The Turnstile pass is a single-use, server-side record.** `POST /api/auth-ext/turnstile` checks the token with siteverify and then stores `turnstile-pass:<nonce>` in Better Auth's `verification` table for 5 minutes. It sets `docchat_turnstile=<nonce>.<HMAC>` with `HttpOnly; Secure; SameSite=Strict; Path=/api/auth`. A Better Auth `before` hook consumes the record on sign-up, so no user row exists without it.
4. **Sign-in failures are counted in the `verification` table** under `signin-failures:<sha256(lowercased email)>`, in a 15-minute window, by Better Auth `before` and `after` hooks. At 3 failures the next sign-in needs a pass (`403 TURNSTILE_REQUIRED`), and a success clears the counter. The email is stored only as a hash.
5. **Rate limits are keyed by `CF-Connecting-IP`.** `RL_SIGNUP` (5/min) covers `POST /api/auth/sign-up/email` and `RL_AUTH` (10/min) covers `POST /api/auth/sign-in/email`. Both run in an Express middleware before the auth handler, which needs the raw body, so no `express.json()` runs in front of it.
6. **Origin check (NFR-13).** Every POST, PUT, PATCH and DELETE under `/api` with an `Origin` whose host is neither the request's `Host` nor `APP_URL`'s host gets `403 BAD_ORIGIN`. So does such a request with no `Origin` and `Sec-Fetch-Site: cross-site`. Better Auth's `trustedOrigins` check still runs on its own routes.
7. **The `(app)` layout's redirect is optimistic.** It redirects to `/sign-in` when the session cookie is missing (`getSessionCookie`), and every API data route validates the session (`requireSession`, 401). A full check inside Next.js would mean importing the Worker-bound auth module into the Next bundle.
8. **`GET /api/me` returns `{user, workspace}` for now.** It is the protected route this task needs. The `usage` field from SRS 5.8 arrives with the quota work.

## Turned down

- **A new table for failure counters or passes:** that means a migration. Better Auth's `verification` table is a generic store with expiry, and we reach it through its own adapter, with no hand-written SQL.
- **A stateless signed pass cookie only:** it could be replayed until it expired. The server-side record makes each pass single use.
- **Counting failures per IP:** shared IPs would put the check on other users. The per-IP rate limit already covers bursts.

## Consequences

- E2E runs on the built Worker: `pnpm test:e2e` builds, applies migrations to `.wrangler/state-12` and starts `wrangler dev --local` on port 8788. The auth secret is generated for each run, and the Turnstile keys are Cloudflare's public test keys.
- `apps/web`'s `build:worker` now passes `-c ../../wrangler.jsonc`, as ADR-009 records. Without it, OpenNext finds no config.
