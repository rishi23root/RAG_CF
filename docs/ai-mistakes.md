# AI mistakes

Places where an AI suggestion was wrong: what it suggested, how it was caught, the fix.

## 10 Dec 2026: test package that no longer runs (T-04)

- **Suggested:** the spec and the project rules named `@cloudflare/vitest-pool-workers` for integration tests.
- **Caught:** a scratch test before any code was written. Its last release (0.23.0) supports Vitest 4 only and fails to start on the pinned Vitest 5.1.2.
- **Fix:** use `@cloudflare/vitest-plugin`, the renamed package (ADR-010).

## 10 Dec 2026: identifier check that rejected real columns (T-04)

- **Suggested:** the plan for the SQL helper allowed identifiers matching `/^[a-z_]+$/`.
- **Caught:** the repository tests. `r2_key` and `sha256` contain digits, so creating a version threw.
- **Fix:** the pattern is `/^[a-z0-9_]+$/`.

## 11 Dec 2026: image limit per image, not per page (T-10)

- **Suggested:** cap each image at 12 million pixels, then let unpdf extract the page's images and pick the largest.
- **Caught:** review. pdf.js decodes every image on a page as it reads it, so three images under the cap reached 257 MB. Measuring the fix also showed that scanned pages were never released, growing 26 MB a page.
- **Fix:** add up the page's declared image pixels before anything is decoded (ADR-014), and release each page after extracting it.

## 11 Dec 2026: highlight scroll tied to the wrong render callback (T-19)

- **Suggested:** the built viewer scrolled to the highlight in `onRenderSuccess`, which reports the canvas, not the text layer that holds the highlight.
- **Caught:** review of the diff, checked against the `react-pdf` source.
- **Fix:** scroll in `onRenderTextLayerSuccess`.

## 11 Dec 2026: unbounded question checks and a failed row for a replaced version (T-13)

- **Suggested:** the plan and first build checked every question the model returned, and saved `failed` without checking that the version was still active.
- **Caught:** review, by probes: 300 candidates made 300 retrieval rounds, and an invalid reply for a replaced version left a `failed` row.
- **Fix:** check at most 10 candidates, and run the active-version check before saving either outcome.
