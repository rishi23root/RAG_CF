import express, { Router } from "express";
import { env } from "cloudflare:workers";

/** Throwaway ADR-009 spike routes (T-02A): the SSE and raw-upload probes. Removed before the M-gate. */
export const spikeRouter = Router();

spikeRouter.get("/sse", (_req, res) => {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  let n = 0;
  const timer = setInterval(() => {
    n += 1;
    res.write(`event: tick\ndata: ${JSON.stringify({ n, at: Date.now() })}\n\n`);
    if (n === 5) {
      clearInterval(timer);
      res.end();
    }
  }, 200);
});

// Raw-body upload through the node:http bridge, written to R2 (T-02).
spikeRouter.post("/upload", express.raw({ limit: "26mb", type: "*/*" }), async (req, res) => {
  const body: unknown = req.body;
  if (!(body instanceof Uint8Array)) return void res.status(400).json({ error: "no body" });
  await env.FILES.put("spike/upload.bin", body);
  const head = await env.FILES.head("spike/upload.bin");
  await env.FILES.delete("spike/upload.bin");
  res.json({ received: body.byteLength, stored: head?.size ?? 0 });
});
