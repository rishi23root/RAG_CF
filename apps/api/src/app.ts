import express, { type Express } from "express";
import { authRouter, meRouter } from "./routes/auth";
import { authExtRouter } from "./routes/auth-ext";
import { documentsRouter } from "./routes/documents";
import { sourcesRouter } from "./routes/sources";
import { receiptsRouter } from "./routes/receipts";
import { spikeRouter } from "./routes/spike";
import { devSmokeRouter } from "./routes/dev-smoke";
import { errorMiddleware } from "./middleware/error";
import { requestLog } from "./middleware/request-log";
import { originCheck } from "./middleware/origin";
import { rateLimitAuth } from "./middleware/rate-limit";
import { conversationsRouter } from "./routes/conversations";
import { createChatRouter, type ChatDeps } from "./routes/chat";
import { appDeps } from "./lib/deps";

export const API_VERSION = "0.0.0";

export interface AppOptions {
  /** Providers and stores for the routes that need them. Tests pass fakes; the Worker uses the real ones. */
  appDeps?: (env: CloudflareEnv) => ChatDeps;
}

export function createApp(options: AppOptions = {}): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(requestLog);

  const api = express.Router();
  api.use(originCheck);
  api.get("/health", (_req, res) => {
    res.json({ ok: true, version: API_VERSION });
  });
  api.use(rateLimitAuth);
  api.use(authRouter);
  api.use(authExtRouter);
  api.use(meRouter);
  api.use(conversationsRouter);
  api.use(createChatRouter(options.appDeps ?? appDeps));
  api.use(documentsRouter);
  api.use(sourcesRouter);
  api.use(receiptsRouter);
  // Throwaway routes for the ADR-009 spike (T-02A). Removed before the M-gate.
  api.use("/spike", spikeRouter);
  api.use("/dev", devSmokeRouter);

  app.use("/api", api);
  app.use(errorMiddleware);
  return app;
}
