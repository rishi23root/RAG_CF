import {
  ApiErrorSchema,
  BulkDeleteResponseSchema,
  DeleteDocumentResponseSchema,
  DocumentDetailSchema,
  DocumentListResponseSchema,
  ReindexResponseSchema,
  UploadResponseSchema,
  type DocumentDetail,
  type DocumentSummary,
  type ListDocumentsQuery,
  type ReindexResponse,
  type UploadResponse,
} from "@docchat/shared";

export class ApiFailure extends Error {
  readonly status: number;
  readonly documentId: string | null;
  readonly requestId: string | null;

  constructor(message: string, status: number, documentId: string | null = null, requestId: string | null = null) {
    super(message);
    this.status = status;
    this.documentId = documentId;
    this.requestId = requestId;
  }
}

const NETWORK_MESSAGE = "Could not reach the server. Check your connection.";

const DEFAULT_MESSAGES: Record<number, string> = {
  409: "You already have this file.",
  413: "This file is too large.",
  415: "This file type is not supported.",
  429: "Too many uploads. Wait a minute and try again.",
};

async function failureOf(res: Response): Promise<ApiFailure> {
  let error: { message: string; documentId?: string; requestId: string } | null = null;
  try {
    const parsed = ApiErrorSchema.safeParse(await res.json());
    if (parsed.success) error = parsed.data.error;
  } catch {
    error = null;
  }
  const message = error?.message ?? DEFAULT_MESSAGES[res.status] ?? "Something went wrong.";
  const requestId = error?.requestId ?? res.headers.get("x-request-id");
  return new ApiFailure(message, res.status, error?.documentId ?? null, requestId);
}

async function send(input: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(input, { credentials: "same-origin", ...init });
  } catch {
    throw new ApiFailure(NETWORK_MESSAGE, 0);
  }
}

/** Builds the list URL from the query's set values only, so no query means exactly /api/documents. */
function listUrl(query: ListDocumentsQuery | undefined): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  const search = params.toString();
  return search ? `/api/documents?${search}` : "/api/documents";
}

export async function listDocuments(query?: ListDocumentsQuery): Promise<DocumentSummary[]> {
  const res = await send(listUrl(query), { cache: "no-store" });
  if (!res.ok) throw await failureOf(res);
  return DocumentListResponseSchema.parse(await res.json()).items;
}

export async function getDocumentDetail(id: string): Promise<DocumentDetail> {
  const res = await send(`/api/documents/${encodeURIComponent(id)}`, { cache: "no-store" });
  if (!res.ok) throw await failureOf(res);
  return DocumentDetailSchema.parse(await res.json());
}

export async function reindexDocument(id: string): Promise<ReindexResponse> {
  const res = await send(`/api/documents/${encodeURIComponent(id)}/reindex`, { method: "POST" });
  if (!res.ok) throw await failureOf(res);
  return ReindexResponseSchema.parse(await res.json());
}

/** Starts the deletion of one document; resolves to the receipt id. */
export async function deleteDocument(id: string): Promise<string> {
  const res = await send(`/api/documents/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) throw await failureOf(res);
  return DeleteDocumentResponseSchema.parse(await res.json()).receiptId;
}

/** Starts the deletion of up to 50 documents; resolves to one receipt id per document. */
export async function deleteDocuments(ids: string[]): Promise<string[]> {
  const res = await send("/api/documents/bulk-delete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids }),
  });
  if (!res.ok) throw await failureOf(res);
  return BulkDeleteResponseSchema.parse(await res.json()).receiptIds;
}

export async function uploadDocument(
  file: File,
  replaceDocumentId?: string,
): Promise<UploadResponse> {
  const headers: Record<string, string> = { "X-Filename": encodeURIComponent(file.name) };
  if (replaceDocumentId) headers["X-Replace-Document-Id"] = replaceDocumentId;
  const res = await send("/api/documents", { method: "POST", body: file, headers });
  if (!res.ok) throw await failureOf(res);
  return UploadResponseSchema.parse(await res.json());
}
