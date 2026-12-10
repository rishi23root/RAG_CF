import { Router, type RequestHandler } from "express";
import { DeletionCountsSchema, DeletionReceiptSchema, receiptSummary, type DeletionCounts, type DeletionReceipt } from "@docchat/shared";
import { getReceipt } from "../db/repos/receipts";
import { AppError } from "../middleware/error";
import { requireCtx, requireSession } from "../middleware/session";

/** Bad or missing counts JSON reads as none. */
function parseCounts(json: string | null): DeletionCounts | null {
  if (!json) return null;
  try {
    const parsed = DeletionCountsSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const getReceiptHandler: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const row = await getReceipt(ctx, String(req.params.id));
    if (!row) throw new AppError("NOT_FOUND", 404, "Receipt not found.");
    const counts = parseCounts(row.counts_json);
    const body: DeletionReceipt = DeletionReceiptSchema.parse({
      id: row.id,
      targetType: row.target_type,
      targetId: row.target_id,
      status: row.status,
      counts,
      startedAt: row.started_at,
      verifiedAt: row.verified_at,
      summary: receiptSummary({ status: row.status, counts }),
    });
    res.setHeader("Cache-Control", "private, no-store");
    res.json(body);
  } catch (err) {
    next(err);
  }
};

export const receiptsRouter = Router();
receiptsRouter.get("/receipts/:id", requireSession, getReceiptHandler);
