# ADR-022: URL import and sources

**Status:** Accepted, 11 Dec 2026. T-23. SRS 3.7, 4.2, 5.8; FR-60 to FR-64, FR-69, NFR-15.

## Context

A source is a place documents come from. Uploads is the built-in source of every workspace. A URL source holds one web page. It is imported by fetching the page from the server, so the fetch is an outbound request that a user can aim at internal addresses. The import must be safe against that, keep a page's boilerplate out of its chunks, and delete everything it made when the user removes the source.

## Decision

1. **The connectors are pure TypeScript.** `packages/connectors` holds the connector interface (FR-61) and two connectors: `upload` and `url`. `apps/api/src/lib/ssrf.ts` binds the runtime fetch and offers a test-only override.
2. **SSRF checks run on the parsed URL.** The URL parser already normalises decimal, hex and octal IPv4 forms, so the checks see the real address. Only http and https are allowed, on ports 80 and 443, with no credentials. These are refused: IPv4 ranges 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.168/16, 198.18/15, 224/4 and 240/4; IPv6 ::, ::1, fc00::/7, fe80::/10, fec0::/10, ff00::/8, 6to4 (2002::/16) when its embedded IPv4 address is blocked, and the IPv4-mapped, compatible and NAT64 forms of a blocked IPv4 address; `localhost`, `*.localhost`, `.internal`, `.local` and single-label names. Every redirect is fetched by hand and checked again, at most 5. One 15 second timer covers all hops and the body. The body is capped at 10 MB, both by its Content-Length header and while it streams. Requests send `User-Agent: DocChatBot/1.0`.
   - Limitation: a Worker has no DNS API, so a public name that resolves to a private address is not caught here. Workers' outbound fetch does not reach the account's private networks, and that is the remaining guard.
3. **HTML is cleaned before it is stored.** HTMLRewriter removes script, style, noscript, template, nav, footer, aside, iframe, svg, canvas, object, embed, link, meta, the site banner (`body > header` only), the form controls (input, button, select, textarea), the ARIA navigation, banner and contentinfo roles, and aria-hidden elements. A `<form>` wrapper and a `<header>` inside an article are kept, so their text stays. R2 holds the cleaned page. Ingestion converts it with toMarkdown, as it does an uploaded HTML file. A page with no visible text after cleaning is refused with a readable error.
   - Trade-off: a site banner that is not a direct child of `<body>` (for example one inside a wrapper `<div>`) is kept in the chunks, because only `body > header` is removed.
4. **The type of a fetched file comes from its bytes.** The magic bytes of a PDF or a DOCX decide the type before the Content-Type does. Any other type is refused.
5. **A URL source has one item.** Its `external_id` is the configured, normalised URL, so a redirect never makes a second document. A sync compares the SHA-256 of the cleaned bytes with the newest version that did not fail. Equal bytes mean no new version. The ids are made in their own step, and the import step first checks for the version its own attempt made, so a retried step never imports twice. Step results and logs hold ids, kinds and short messages only.
6. **Source errors are readable.** Too large, timeout, too many redirects, blocked address, HTTP error, unsupported type and quota are stored in `sources.last_error`. Any other failure of a run sets "The import failed. Try again."
7. **URL imports and syncs share the upload rate limit.** They use the `RL_UPLOAD` binding with the key prefix `url:`, at 10 a minute per user (NFR-15). The document and storage quotas are checked when the source is created, and again in the import step.
8. **Deleting a source.** The `deleting` mark lives in `config_json`, so the schema does not change. The status column allows only idle, syncing and error. `DELETE /api/sources/:id` begins the delete of each document through the existing delete flow (ADR-019) and returns their receipt ids. It then starts a `purge` instance of `SyncSourceWorkflow`. The purge removes the source row once no document references it, because `documents.source_id` is a foreign key. It runs 40 rounds, 30 seconds apart. A repeat DELETE starts a new purge. The Uploads source cannot be deleted (400 `NOT_DELETABLE`).
9. **Citations gain `url` and `headingPath`.** Both are optional. `url` must be http or https. The answer service fills them for a document from a URL source: `url` is the document's `external_id`, and `headingPath` is the chunk's heading path, cut to 300 characters keeping its end behind an ellipsis. Uploaded documents get neither field. The stored message keeps them in `citations_json`, and the delete flow clears that column with the rest of the answer.
10. **Spike Workflow routes removed.** The ADR-009 spike's Workflow routes (`/api/spike/wf/*` in `apps/api/src/routes/spike.ts`, and `apps/web/app/spike/wf`) and `apps/api/src/workflows/spike-step.ts` are removed, because the sync Workflow now takes real params and refuses the spike's `{ key }` params. ADR-019 removed the delete kind the same way. The other spike routes stay until the M-gate.

## Turned down

- **A new migration with a `deleting` source status.** This change may not alter the schema. The config mark does the same job.
- **Re-checking the target address with DNS over HTTPS.** It is a second outbound call, and a rebinding name can still answer differently on each lookup.
- **Storing the raw HTML.** The boilerplate would reach the chunks and cost storage.

## Consequences

- A source being deleted is hidden from the API at once, but its row stays until the purge finds no documents. A repeat DELETE returns the receipts of what is left.
- A purge that runs out of rounds before its documents are gone reports `waiting`. Its source row stays, and the next DELETE starts a new purge.
- A public name that resolves to a private address is not caught by the checks. The Worker's outbound network is the guard for that case.
- Citations of web pages show their URL and heading in the chip, the source panel and a refusal's closest passages. The model never sees the URL: the prompt source is unchanged.
