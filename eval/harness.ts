// Account, corpus and golden-set run for the eval. Everything goes through ApiClient (HTTP only).
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Citation } from "../packages/shared/src/chat-events";
import { ApiClient, ApiError, foldAnswer, type Folded } from "./client";
import { CORPUS } from "./corpus";
import { scoreItem, type Passage, type ScoredItem } from "./metrics";
import type { GoldenItem } from "./schema";

/** A scored passage from a citation: the citation number, the corpus key (or null) and the text. */
export function passageFor(citation: Citation, doc: string | null, text: string): Passage {
  return {
    n: citation.n,
    doc,
    versionNo: citation.versionNo,
    pageStart: citation.pageStart,
    pageEnd: citation.pageEnd,
    text,
  };
}

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface Creds {
  email?: string;
  password?: string;
}

/** Credentials from EVAL_EMAIL and EVAL_PASSWORD (or the _B pair). Both or neither; one alone is a mistake. */
export function credsFrom(env: Record<string, string | undefined>, suffix: "" | "_B"): Creds {
  const email = env[`EVAL_EMAIL${suffix}`];
  const password = env[`EVAL_PASSWORD${suffix}`];
  if ((email === undefined) !== (password === undefined)) {
    throw new Error(`set both EVAL_EMAIL${suffix} and EVAL_PASSWORD${suffix}, or neither`);
  }
  return email === undefined || password === undefined ? {} : { email, password };
}

function randomCredentials(): { email: string; password: string } {
  return {
    email: `eval-${randomBytes(6).toString("hex")}@example.test`,
    password: randomBytes(18).toString("base64url"),
  };
}

/** Signs in with the given account, or signs up a fresh random one. */
export async function openAccount(client: ApiClient, creds: Creds): Promise<void> {
  if (creds.email !== undefined && creds.password !== undefined) {
    await client.signIn(creds.email, creds.password).catch(() => {
      throw new Error("sign-in failed: check the EVAL_EMAIL and EVAL_PASSWORD values");
    });
  } else {
    const fresh = randomCredentials();
    await client.signUp(fresh.email, fresh.password, "Eval runner").catch(() => {
      throw new Error("sign-up failed: set EVAL_EMAIL and EVAL_PASSWORD to an existing account");
    });
  }
  if (!client.hasSession) throw new Error("the account has no session cookie");
}

export interface Corpus {
  idByKey: Map<string, string>;
  keyById: Map<string, string>;
}

/**
 * Makes sure each corpus document exists with every version. A ready document with all its versions is
 * reused; missing versions are uploaded in order, each one waited for.
 */
export async function ensureCorpus(client: ApiClient, log: (line: string) => void): Promise<Corpus> {
  const listed = await client.listDocuments();
  const idByKey = new Map<string, string>();
  for (const doc of CORPUS) {
    const existing = listed.items.find((d) => d.title === doc.filename);
    let documentId: string | undefined = existing?.id;
    let latestNo = 0;
    let latestId: string | undefined;
    if (documentId !== undefined) {
      const detail = await client.documentDetail(documentId);
      const latest = detail.versions.reduce<(typeof detail.versions)[number] | undefined>(
        (best, v) => (best === undefined || v.versionNo > best.versionNo ? v : best),
        undefined,
      );
      if (latest === undefined) throw new Error(`corpus ${doc.key}: the document has no versions`);
      latestNo = latest.versionNo;
      latestId = latest.id;
    }
    if (latestNo > doc.versions.length) {
      throw new Error(`corpus ${doc.key}: the account holds ${latestNo} versions, the corpus has ${doc.versions.length}`);
    }
    if (documentId !== undefined && latestId !== undefined && latestNo === doc.versions.length) {
      await client.waitReady(documentId, latestId);
      log(`corpus ${doc.key}: reused`);
      idByKey.set(doc.key, documentId);
      continue;
    }
    for (const path of doc.versions.slice(latestNo)) {
      const up = await client.upload(readFileSync(join(REPO_ROOT, path)), doc.filename, documentId);
      await client.waitReady(up.documentId, up.versionId);
      documentId = up.documentId;
    }
    if (documentId === undefined) throw new Error(`corpus ${doc.key}: no document`);
    log(`corpus ${doc.key}: uploaded ${doc.versions.length - latestNo} version(s)`);
    idByKey.set(doc.key, documentId);
  }
  return { idByKey, keyById: new Map([...idByKey].map(([key, id]) => [id, key])) };
}

export interface GoldenRun {
  scored: ScoredItem[];
  // The first citation of a corpus document, for the isolation probe.
  sample: { documentId: string; chunkId: string } | null;
}

const yesNo = (value: boolean | null): string => (value === null ? "n/a" : value ? "yes" : "no");

async function askFolded(client: ApiClient, conversationId: string, item: GoldenItem, log: (line: string) => void): Promise<Folded> {
  try {
    return foldAnswer(await client.ask(conversationId, item.question));
  } catch (err) {
    // A failed request is an error answer for this item; the run goes on. Only the code is logged.
    log(`${item.id} request failed${err instanceof ApiError ? ` (HTTP ${err.status})` : ""}`);
    return foldAnswer([]);
  }
}

/** Asks every item in its own conversation, fetches the cited passages and scores each item. */
export async function runGolden(
  client: ApiClient,
  corpus: Corpus,
  items: readonly GoldenItem[],
  log: (line: string) => void,
): Promise<GoldenRun> {
  const scored: ScoredItem[] = [];
  let sample: GoldenRun["sample"] = null;
  for (const item of items) {
    const conversation = await client.createConversation();
    const folded = await askFolded(client, conversation.id, item, log);
    const passages: Passage[] = [];
    for (const citation of folded.citations) {
      const doc = corpus.keyById.get(citation.documentId) ?? null;
      if (doc !== null && sample === null) sample = { documentId: citation.documentId, chunkId: citation.chunkId };
      const text = (await client.chunkText(citation.documentId, citation.chunkId)) ?? citation.snippet;
      passages.push(passageFor(citation, doc, text));
    }
    const result = scoreItem({
      item,
      status: folded.status,
      unverified: folded.unverified,
      answer: folded.answer,
      passages,
      lowConfidence: folded.lowConfidence,
    });
    scored.push(result);
    log(`${item.id} ${result.status} hit:${yesNo(result.passageHit)} correct:${yesNo(result.correct)}`);
  }
  return { scored, sample };
}
