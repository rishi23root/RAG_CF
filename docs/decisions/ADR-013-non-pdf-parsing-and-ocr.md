# ADR-013: Non-PDF parsing and OCR of scanned pages

**Status:** Accepted, 10 Dec 2026. Issue #16 (T-10). SRS 6.2.1 to 6.2.3, FR-11, FR-17, FR-18.

## Decision

1. **One entry point,** `parseDocument(bytes, mimeType, providers)`, returns pages that `chunkBlocks` takes.
2. **Page `0` means no page number.** It is used only when a malformed PDF is converted as a whole. The ingestion workflow stores it as a null page.
3. **Tables in OCR text stay as text,** so every chunk of a scanned page keeps kind `ocr` (FR-18) without a chunker change.
4. **Scans are encoded from RGBA by a small PNG writer,** not with `extractImages`' `format: 'png'`, because the image is flattened over white and downscaled first.
5. **Images over 12 million pixels are not decoded.** A decoded image takes several bytes per pixel, and a 600 dpi page would pass the Worker's 128 MB limit. The page is reported as having no readable text.

## Turned down

- **A "page unknown" `null` in `ParsedPage`:** the chunker types `page` as a number, and it is outside this ticket.
- **Decoding large scans and then downscaling:** the decode itself is what exceeds the limit.

## Consequences

- Scans at about 400 dpi and above are not read, only reported.
- To report a dropped scan, the declared image sizes are read from the file, because pdf.js drops an image without saying so. A short page in a file with an oversized image is reported even if it had no scan.
- A large table in a scanned page can be split without its header row.
- `chunkBlocks` writes `(page 0)` into the context prefix of a converted PDF.
