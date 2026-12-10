import { Router } from "express";
import { env } from "cloudflare:workers";
import {
  createWorkersAiProviders,
  isLocalDevRequest,
  runSmokeCheck,
  type AiBinding,
} from "@docchat/providers";

/** Local-dev-only smoke test of the Workers AI providers (T-05). Registered in every env; answers 404 unless the app URL and request host are local. */
export const devSmokeRouter = Router();

devSmokeRouter.get("/smoke", async (req, res) => {
  if (!isLocalDevRequest(env.APP_URL, req.hostname)) return void res.status(404).json({ error: "not found" });
  const gatewayId = (env as { AI_GATEWAY_ID?: string }).AI_GATEWAY_ID;
  try {
    const providers = createWorkersAiProviders({
      AI: env.AI as unknown as AiBinding,
      LLM_MODEL: env.LLM_MODEL,
      LLM_FALLBACK_MODEL: env.LLM_FALLBACK_MODEL,
      EMBED_MODEL: env.EMBED_MODEL,
      RERANK_MODEL: env.RERANK_MODEL,
      AI_GATEWAY_ID: gatewayId,
    });
    const result = await runSmokeCheck(providers);
    res.json({ ok: true, ...result });
  } catch (error) {
    res.status(500).json({ ok: false, error: error instanceof Error ? error.message : "smoke check failed" });
  }
});
