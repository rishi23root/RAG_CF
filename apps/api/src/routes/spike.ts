import express, { Router } from "express";
import { env } from "cloudflare:workers";

/** Throwaway ADR-009 spike routes (T-02A): start each Workflow from Express and read its status. */
export const spikeRouter = Router();

export const SPIKE_KEY = "spike/probe.txt";
export const SPIKE_BODY = "docchat workflow spike probe";

const BINDINGS = { ingest: "INGEST_WF", delete: "DELETE_WF", sync: "SYNC_WF" } as const;
type Kind = keyof typeof BINDINGS;
const isKind = (value: string | undefined): value is Kind => value !== undefined && value in BINDINGS;

spikeRouter.get("/wf/:kind", async (req, res) => {
  const kind = req.params.kind;
  if (!isKind(kind)) return void res.status(404).json({ error: "unknown workflow" });
  await env.FILES.put(SPIKE_KEY, SPIKE_BODY);
  const instance = await env[BINDINGS[kind]].create({ params: { key: SPIKE_KEY } });
  res.status(202).json({ kind, id: instance.id, via: "express", expectedSize: SPIKE_BODY.length });
});

spikeRouter.get("/wf/:kind/:id", async (req, res) => {
  const kind = req.params.kind;
  if (!isKind(kind)) return void res.status(404).json({ error: "unknown workflow" });
  const instance = await env[BINDINGS[kind]].get(req.params.id);
  res.json({ kind, id: instance.id, ...(await instance.status()) });
});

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
