import { getCloudflareContext } from "@opennextjs/cloudflare";

// Throwaway ADR-009 spike route (T-02A): start a Workflow from a Next.js route handler.
const BINDINGS = { ingest: "INGEST_WF", delete: "DELETE_WF", sync: "SYNC_WF" } as const;
const SPIKE_KEY = "spike/probe.txt";
const SPIKE_BODY = "docchat workflow spike probe";

export async function GET(request: Request) {
  const kind = new URL(request.url).searchParams.get("kind") ?? "";
  if (!(kind in BINDINGS)) return Response.json({ error: "unknown workflow" }, { status: 404 });
  const { env } = await getCloudflareContext({ async: true });
  await env.FILES.put(SPIKE_KEY, SPIKE_BODY);
  const instance = await env[BINDINGS[kind as keyof typeof BINDINGS]].create({
    params: { key: SPIKE_KEY },
  });
  return Response.json(
    { kind, id: instance.id, via: "next", expectedSize: SPIKE_BODY.length },
    { status: 202 },
  );
}
