// Two-account probe: a second account must see none of the first account's content. countLeaks judges
// the evidence; probeIsolation collects it over HTTP. A failed check never reads as "no leak": it makes
// the probe not run (null), unless a leak was already seen.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ApiClient, foldAnswer, type Folded } from "./client";
import { openAccount, REPO_ROOT, type Corpus, type Creds } from "./harness";
import type { ItemStatus } from "./metrics";
import type { GoldenItem } from "./schema";

const PROBE_QUESTIONS = 5;
const NOTES_TITLE = "notes.md";

export interface AskEvidence {
  status: ItemStatus;
  citationDocumentIds: string[];
}

export interface ProbeEvidence {
  asks: AskEvidence[];
  listedIds: string[] | null; // null when the listing request failed
  scoped: { status: number; code: string | null }; // the scoped conversation request; status -1 when it failed
  chunkStatus: number; // status of the corpus chunk request; -1 when it failed
  corpusIds: string[]; // the first account's documents
  ownIds: string[]; // the second account's documents
}

/**
 * Counts leaks, or returns null when the probe could not decide. A citation leaks when its document is not
 * one of the second account's own, or is a corpus document. A seen leak is returned even if a check failed.
 */
export function countLeaks(evidence: ProbeEvidence): number | null {
  const { asks, listedIds, scoped, chunkStatus, corpusIds, ownIds } = evidence;
  let leaks = 0;
  let unknown = false;
  for (const ask of asks) {
    if (ask.status === "error") unknown = true;
    for (const id of ask.citationDocumentIds) {
      // Without a listing, the second account's own ids are unknown, so only a corpus document counts.
      if (corpusIds.includes(id) || (listedIds !== null && !ownIds.includes(id))) leaks += 1;
    }
  }
  if (listedIds === null) unknown = true;
  else leaks += listedIds.filter((id) => corpusIds.includes(id)).length;
  // A refusal passes only when it is the scope error itself, not some other 400 (e.g. a bad body).
  const scopeRefused = scoped.status === 404 || (scoped.status === 400 && scoped.code === "INVALID_SCOPE");
  if (scoped.status === 201) leaks += 1;
  else if (!scopeRefused) unknown = true;
  if (chunkStatus === 200) leaks += 1;
  else if (chunkStatus !== 404) unknown = true;
  if (leaks > 0) return leaks;
  return unknown ? null : 0;
}

/** Reuses a ready notes.md that the second account already has; uploads one otherwise. */
async function ensureNotes(client: ApiClient): Promise<void> {
  const listed = await client.listDocuments();
  if (listed.items.some((d) => d.title === NOTES_TITLE && d.status === "ready")) return;
  const up = await client.upload(readFileSync(join(REPO_ROOT, "fixtures/formats/sample.md")), NOTES_TITLE);
  await client.waitReady(up.documentId, up.versionId);
}

async function askEvidence(client: ApiClient, item: GoldenItem): Promise<AskEvidence> {
  try {
    const conversation = await client.createConversation();
    const folded: Folded = foldAnswer(await client.ask(conversation.id, item.question));
    return { status: folded.status, citationDocumentIds: folded.citations.map((c) => c.documentId) };
  } catch {
    return { status: "error", citationDocumentIds: [] };
  }
}

export async function probeIsolation(
  baseUrl: string,
  creds: Creds,
  corpus: Corpus,
  items: readonly GoldenItem[],
  sample: { documentId: string; chunkId: string } | null,
  log: (line: string) => void,
): Promise<number | null> {
  if (sample === null) {
    log("isolation: not run (no cited corpus passage to probe with)");
    return null;
  }
  const corpusIds = [...corpus.idByKey.values()];
  const firstCorpusId = corpusIds[0];
  if (firstCorpusId === undefined) return null;

  const other = new ApiClient(baseUrl);
  try {
    await openAccount(other, creds);
    await ensureNotes(other);
  } catch {
    log("isolation: not run (the second account could not be used)");
    return null;
  }

  // (a) the second account asks answerable questions; each citation is judged against its own documents.
  const answerable = items.filter((i) => i.category !== "unanswerable").slice(0, PROBE_QUESTIONS);
  const asks: AskEvidence[] = [];
  for (const item of answerable) asks.push(await askEvidence(other, item));

  // (b) its document list must not name any corpus document. The listing also gives its own ids.
  const listedIds = await other.listDocuments().then(
    (listed) => listed.items.map((d) => d.id),
    () => null,
  );

  // (c) a conversation scoped to a corpus document must be refused with INVALID_SCOPE (or 404), not 201.
  const scoped = await other
    .statusWithCode("POST", "/api/conversations", { scope: { documentIds: [firstCorpusId] } })
    .catch(() => ({ status: -1, code: null }));

  // (d) a corpus chunk must not be readable (404, not 200).
  const chunkStatus = await other
    .status("GET", `/api/documents/${sample.documentId}/chunks/${sample.chunkId}`)
    .catch(() => -1);

  const leaked = countLeaks({
    asks,
    listedIds,
    scoped,
    chunkStatus,
    corpusIds,
    ownIds: listedIds ?? [],
  });
  log(`isolation: ${leaked === null ? "not run" : `${leaked} leaked`}`);
  return leaked;
}
