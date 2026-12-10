import express, { type Express } from "express";
import { spikeRouter } from "./routes/spike";
import { devSmokeRouter } from "./routes/dev-smoke";

export const API_VERSION = "0.0.0";

export function createApp(): Express {
  const app = express();
  app.disable("x-powered-by");

  const api = express.Router();
  api.get("/health", (_req, res) => {
    res.json({ ok: true, version: API_VERSION });
  });
  // Throwaway routes for the ADR-009 spike (T-02A). Removed before the M-gate.
  api.use("/spike", spikeRouter);
  api.use("/dev", devSmokeRouter);

  app.use("/api", api);
  return app;
}
