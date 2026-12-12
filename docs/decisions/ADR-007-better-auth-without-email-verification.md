# ADR-007: Better Auth with email and password, without email verification

**Status:** Accepted.
**Date:** 11 Dec 2026 (recorded after the fact from SRS 9.1 and the code)

## Context

Users need accounts so that each user's documents stay private (C2). SRS assumption A5 says there is no outbound email service in phase 1. Without one, a sign-up cannot be confirmed by an emailed link. The auth library runs on D1 (ADR-010 covers the database layer).

## Decision

- Auth is Better Auth (`apps/api/src/routes/auth.ts`), with email and password enabled, `minPasswordLength: 10` and `maxPasswordLength: 128`. Sign-up signs the user in at once (`autoSignIn: true`). Email verification is not configured, so an address is not checked.
- Each new user gets a workspace when the user row is created (`databaseHooks.user.create`).
- Sessions last 7 days and refresh after one day (`session.expiresIn`, `session.updateAge`).
- Turnstile guards the risky steps. `POST /sign-up/email` needs a valid Turnstile pass, and so does sign-in from the 4th attempt for the same email within 15 minutes (the counter counts the current attempt, so `attempts > 3`; a successful sign-in clears it). The pass is consumed once (`middleware/turnstile.ts`). The failure counter is hashed (SHA-256 of the lowercased email), not stored as the address.
- Rate limits sit in front of these routes: sign-up and sign-in are limited per client IP (`RL_SIGNUP` 5 a minute, `RL_AUTH` 10 a minute). Better Auth's own rate limiter is turned off (`rateLimit: { enabled: false }`).
- Expired rows of the failure counter and of Turnstile passes are deleted by the 15-minute cron (`apps/api/src/scheduled.ts`).

## Options turned down

- **Email verification with an outbound email service.** No email service is set up for phase 1 (SRS A5). Turned down for now.
- **OAuth or a hosted identity provider.** It adds an outside party for user data (C2). Not used.
- **Own auth code (scrypt and a session table).** SRS R13 names this as the fallback if Better Auth does not work on D1. The code uses Better Auth, so the fallback is not in use.

## Consequences and trade-off

- Anyone can create many accounts from one address. Turnstile and the IP rate limits make that harder, but they do not stop a determined user. Free sign-up can therefore burn Workers AI spend (SRS R9). The README lists this as a risk.
- An address that is mistyped at sign-up is accepted, because nothing checks that the address receives mail.
- Password reset is not built. The README lists account recovery as not built.

Related: ADR-011 (`ADR-011-auth-sessions-and-turnstile.md`, sessions and Turnstile in detail), ADR-010 (D1 layer), ADR-026 (privacy hardening).
