import {
  CreateSourceResponseSchema,
  DeleteSourceResponseSchema,
  DeletionReceiptSchema,
  SourceListResponseSchema,
  SyncSourceResponseSchema,
  type DeletionReceipt,
  type Source,
} from "@docchat/shared";
import { jsonRequest, send } from "@/components/chat/api";

const sourceUrl = (id: string) => `/api/sources/${encodeURIComponent(id)}`;

export async function listSources(): Promise<Source[]> {
  const res = await send("/api/sources");
  return SourceListResponseSchema.parse(await res.json()).items;
}

/** Starts an import. Resolves with the new source's id; the server refuses a bad URL with a readable message. */
export async function addUrlSource(url: string): Promise<string> {
  const res = await send("/api/sources", jsonRequest("POST", { type: "url", url }));
  return CreateSourceResponseSchema.parse(await res.json()).sourceId;
}

export async function syncSource(id: string): Promise<void> {
  const res = await send(`${sourceUrl(id)}/sync`, { method: "POST" });
  SyncSourceResponseSchema.parse(await res.json());
}

/** Resolves with the receipt ids of the documents removed. Empty when the source had none. */
export async function deleteSource(id: string): Promise<string[]> {
  const res = await send(sourceUrl(id), { method: "DELETE" });
  return DeleteSourceResponseSchema.parse(await res.json()).receiptIds;
}

export async function getReceipt(id: string): Promise<DeletionReceipt> {
  const res = await send(`/api/receipts/${encodeURIComponent(id)}`);
  return DeletionReceiptSchema.parse(await res.json());
}
