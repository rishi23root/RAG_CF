import { newId } from "../../lib/ids";
import { getScoped, insertScoped, updateScoped } from "../scoped";
import type { Ctx, ReceiptRow } from "../types";

// Receipts are never deleted: they record that a deletion happened.
export async function createReceipt(
  ctx: Ctx,
  input: { target_type: ReceiptRow["target_type"]; target_id: string },
): Promise<ReceiptRow> {
  const row: ReceiptRow = {
    id: newId(),
    workspace_id: ctx.workspaceId,
    target_type: input.target_type,
    target_id: input.target_id,
    status: "running",
    counts_json: null,
    started_at: Date.now(),
    verified_at: null,
  };
  const { workspace_id: _workspaceId, ...values } = row;
  await insertScoped(ctx, "deletion_receipts", values);
  return row;
}

export function getReceipt(ctx: Ctx, id: string): Promise<ReceiptRow | null> {
  return getScoped<ReceiptRow>(ctx, "deletion_receipts", id);
}

const RECEIPT_PATCH = ["status", "counts_json", "verified_at"] as const;

export function updateReceipt(
  ctx: Ctx,
  id: string,
  patch: Partial<Pick<ReceiptRow, (typeof RECEIPT_PATCH)[number]>>,
): Promise<boolean> {
  return updateScoped(ctx, "deletion_receipts", id, patch, RECEIPT_PATCH);
}
