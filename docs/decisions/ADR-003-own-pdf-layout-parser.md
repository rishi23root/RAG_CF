# ADR-003: Own PDF layout parser

**Status:** Accepted.
**Date:** 11 Dec 2026 (recorded after the fact from SRS 9.1 and the code)

## Context

The project requirements name long PDFs full of tables as a main case (SRS 1.2, C4). Citations must show a page number, and tables must keep their rows and columns. Cloudflare's `toMarkdown` converts a PDF to one Markdown string. Its output has page structure only when the PDF is tagged (PDF/UA). Untagged PDFs come back as plain page text without reliable page boundaries (SRS 6.2.3).

Sending a user's PDF to an outside parsing service would share private documents with a third party (C2; SRS 6.2.4).

## Decision

PDFs are parsed in the Worker by `packages/rag/src/parse`. The parser uses unpdf (the serverless pdf.js build) to read pages and lays them out with pure TypeScript rules: headings, paragraphs, tables, running headers and footers, and page numbers. Each page keeps its number, so citations can point to a page. The rules and their known limits are in ADR-011 (`ADR-011-pdf-layout-parser.md`).

`toMarkdown` is used for PDFs in one case only: when unpdf throws on a malformed file. The whole document is then read as one unknown-page block, and a warning is stored. Other formats (DOCX, XLSX, CSV, HTML) use `toMarkdown`, see ADR-014. Scanned pages go to OCR, also in ADR-014.

## Options turned down

- **`toMarkdown` for all PDFs.** Page boundaries and tables are lost for untagged files. Turned down.
- **An external parsing API.** Private documents would leave the platform. Turned down (C2).
- **A Container running a native parser.** Node-only native modules such as canvas or sharp are not allowed in the Worker (CLAUDE.md, rule 9). A Container fallback is designed but not built (SRS 6.2.5).

## Consequences and trade-off

- The parser is heuristic. Layouts it has not seen fall back to plain paragraphs, which are still searchable and cited by page, but tables may be lost (SRS risk R1). The README lists this as a risk.
- The sample PDFs are in `fixtures/pdfs/`, written by `scripts/make-fixtures.ts`. The fixture tests are in `packages/rag/src/parse/testing/`. The fixtures do not cover every real-world layout.
- Scale: the parser reads at most 25 pages per Workflow step, so one large file runs in several steps (CLAUDE.md, rule 9).

Related: ADR-011 (parser rules), ADR-014 (other formats and OCR), ADR-004 (the gate uses these citations).
