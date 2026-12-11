# DocChat evaluation report

## Isolation, version-swap, delete and table suites

The four local suites (`apps/api/test/db/suite-*.test.ts`) run in CI on every pull request: the `checks` job runs
all of them and the `isolation` job runs the isolation suite on its own. They use fake models and a fake vector
store, so they prove the gates, not answer quality.

The remote variant runs the same four suites against a deployed DocChat with real models. It has **not been run**,
because there is no deployment yet. To run it, make two accounts by hand in the browser, then:

```sh
E2E_BASE_URL=https://<deployed-host> \
REMOTE_A_EMAIL=... REMOTE_A_PASSWORD=... \
REMOTE_B_EMAIL=... REMOTE_B_PASSWORD=... \
pnpm test:remote
```

The variables are `E2E_BASE_URL`, `REMOTE_A_EMAIL`, `REMOTE_A_PASSWORD`, `REMOTE_B_EMAIL` and `REMOTE_B_PASSWORD`.
Values are never printed. The spec is `e2e/remote/suites.spec.ts` (ADR-028).

| Suite                  | Local (CI) | Remote (deployed) |
| ---------------------- | ---------- | ----------------- |
| Isolation (SRS 7.4)    | run in CI  | not run           |
| Version swap (SRS 7.5) | run in CI  | not run           |
| Delete (SRS 7.6)       | run in CI  | not run           |
| Table (SRS 7.7)        | run in CI  | not run           |
