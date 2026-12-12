# ADR-016: Source viewer

**Status:** Accepted, 11 Dec 2026. Issue #25 (T-19). SRS 3.4 (FR-36 to FR-38), NFR-16, NFR-51.

## Decision

1. **`react-pdf` renders the cited page.** The pdf.js worker is a built asset of the app, so it loads from the app's own origin. The viewer is loaded client-only, which keeps pdf.js out of the Worker bundle.
2. **`hoistPattern` in `pnpm-workspace.yaml` excludes `pdfjs-dist`.** With the package hoisted, `unpdf` uses its fonts in Node, parses differently from the Worker and 3 parser tests fail.
3. **The panel is a native `<dialog>`:** a modal sheet below 1024px, a non-modal side panel above.
4. **Matching compares letters and digits only,** line by line, then by table cell or sentence. A short piece is marked only when it occurs once.
5. **A citation to a version that is no longer shown** gets the stored snippet and "This version has been replaced". No file or chunk is requested. The shown version comes from `GET /api/documents/:id`.

## Turned down

- **Font options in `packages/rag/src/parse/pdf.ts`** instead of the hoist rule: the parser should not change to suit the viewer.
- **A version parameter on the file route:** the check before opening covers all but the moment between two requests.
- **Edit-distance matching:** the chunk text comes from a PDF text layer, so differences are mostly spacing and punctuation.

## Consequences

- No pdf.js character maps or standard fonts are served. Some PDFs with fonts that are not embedded may get no highlight; the page and the snippet still show.
- The standard pdf.js build is used, not the legacy one for older browsers.
- `pdfjs-dist` in `apps/web/package.json` must equal the version `react-pdf` depends on (6.5.438 today). The table browser test fails if they differ.
