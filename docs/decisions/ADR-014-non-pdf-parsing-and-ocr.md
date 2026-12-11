# ADR-014: Non-PDF parsing and OCR of scanned pages

**Status:** Accepted, 10 Dec 2026. Issue #16 (T-10). SRS 6.2.1 to 6.2.3, FR-11, FR-17, FR-18.

## Decision

1. **One entry point,** `parseDocument(bytes, mimeType, providers)`, returns pages that `chunkBlocks` takes.
2. **Page `0` means no page number.** It is used only when a malformed PDF is converted as a whole. The ingestion workflow stores it as a null page.
3. **Tables in OCR text stay as text,** so every chunk of a scanned page keeps kind `ocr` (FR-18) without a chunker change.
4. **Scans are encoded from RGBA by a small PNG writer,** not with `extractImages`' `format: 'png'`, because the image is flattened over white and downscaled first.
5. **A page whose images add up to more than 12 million pixels is not decoded.** pdf.js decodes every image on a page as it reads it, at several bytes per pixel. Before that, `extractPages` writes the page out alone, and the declared sizes of its image objects and inline images are added up. Over the limit, only the page's text is read, and a page with little text is reported as having no readable text.

## Turned down

- **A "page unknown" `null` in `ParsedPage`:** the chunker types `page` as a number, and it is outside this ticket.
- **Decoding large scans and then downscaling:** the decode itself is what exceeds the limit.
- **A limit per image only:** three images that each pass it still reached 257 MB.
- **Patching pdf.js to count while it decodes:** its bundle is minified, so the patch cannot be reviewed.

## Consequences

- Scans at about 400 dpi and above are not read, only reported. So are layered (mixed raster) scans whose layers add up to more than the limit.
- A page with little text and large pictures is reported, even if it was not a scan.
- Inline images are counted only in content that is uncompressed or `FlateDecode`. Behind another filter, only the per-image limit applies.
- Each PDF page is written out once more before it is read.
- A large table in a scanned page can be split without its header row.
- `chunkBlocks` writes `(page 0)` into the context prefix of a converted PDF.
