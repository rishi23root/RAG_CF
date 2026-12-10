import { Router, type RequestHandler } from "express";
import {
  DeletionReceiptSchema,
  DocumentIdSchema,
  parseDeletionCounts,
  receiptSummary,
  type DeletionReceipt,
} from "@docchat/shared";
import { getReceipt } from "../db/repos/receipts";
import { AppError } from "../middleware/error";
import { requireCtx, requireSession } from "../middleware/session";

const getReceiptHandler: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    // Receipt ids are ULIDs. A malformed id is the same 404 as an unknown one.
    const id = DocumentIdSchema.safeParse(req.params.id);
    const row = id.success ? await getReceipt(ctx, id.data) : null;
    if (!row) throw new AppError("NOT_FOUND", 404, "Receipt not found.");
    const counts = parseDeletionCounts(row.counts_json);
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
