import { Router } from "express";
import express from "express";
import { TurnstileRequestSchema, type TurnstileResponse } from "@docchat/shared";
import { AppError } from "../middleware/error";
import { issueTurnstilePass, verifyTurnstileToken } from "../middleware/turnstile";

export const authExtRouter = Router();

authExtRouter.post("/auth-ext/turnstile", express.json({ limit: "4kb" }), async (req, res, next) => {
  try {
    const parsed = TurnstileRequestSchema.safeParse(req.body);
    if (!parsed.success) throw new AppError("INVALID_INPUT", 400, "Invalid request.");
    const ok = await verifyTurnstileToken(parsed.data.token, req.header("cf-connecting-ip"));
    if (!ok) throw new AppError("TURNSTILE_FAILED", 400, "The human check failed. Try again.");
    res.setHeader("Set-Cookie", await issueTurnstilePass());
    const body: TurnstileResponse = { ok: true };
    res.json(body);
  } catch (err) {
    next(err);
  }
});
