# ADR-008: Cloudflare AI Search rejected

**Status:** Accepted.
**Date:** 11 Dec 2026 (recorded after the fact from SRS 9.1 and the code)

## Context

Cloudflare offers AI Search (formerly AutoRAG), a managed retrieval product. It indexes a data source, chunks documents, runs hybrid search and provides ready-made UI snippets. Using it would be the quickest way to a working retrieval path.

The project requirements forbid a ready-made "chat with your documents" product. SRS 1.4 records that AI Search was considered and rejected for this reason.

## Decision

Build the retrieval pipeline from primitives: Workers AI for embeddings, reranking and generation; Vectorize for candidate vectors; D1 with FTS5 for keyword search and the authority on ownership and versions. Parsing, chunking, the evidence gate and the citation verifier are RAG Chat code (`packages/rag`).

## Options turned down

- **AI Search as the retrieval layer.** It would run chunking, indexing and search outside our control. Our rules need the D1 gate on every candidate (ADR-002), per-version activation (ADR-006) and verified delete (ADR-019). A managed index does not expose those hooks.
- **AI Search with a thin UI.** It would still be a ready-made chat-with-documents product in substance, so it is turned down for the same reason.

## Consequences and trade-off

- More code to own: the PDF layout parser (ADR-003, ADR-011), the chunker, the gate (ADR-004, ADR-018) and the verifier (ADR-020).
- More tests are needed to prove behaviour that a managed product would provide, for example the isolation suites (ADR-028).
- Retrieval quality is not measured on real models yet. See `eval/report.md` (fake models only).

Related: ADR-002 (Vectorize and D1 roles), ADR-004 (refuse-first gate), ADR-001 (Express on Workers).
