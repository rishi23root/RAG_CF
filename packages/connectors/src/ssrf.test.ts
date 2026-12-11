import { describe, expect, it } from "vitest";
import { checkUrl, safeFetch, URL_IMPORT_LIMITS } from "./ssrf";
import { SourceError } from "./types";

/** Returns the SourceError code thrown by fn, or "other" for any other failure. */
function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof SourceError ? err.code : "other";
  }
  return "none";
}

/** Awaits p and returns the SourceError it rejects with. */
async function errorOf(p: Promise<unknown>): Promise<SourceError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof SourceError) return err;
    throw err;
  }
  throw new Error("expected a SourceError");
}

type Handler = (url: string, init: RequestInit | undefined) => Response | Promise<Response>;

/** A fake fetch that records every call and answers with handler. */
function fakeFetch(handler: Handler) {
  const calls: string[] = [];
  const inits: (RequestInit | undefined)[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(String(input));
    inits.push(init);
    return handler(String(input), init);
  }) as typeof fetch;
  return { fetch: fetchFn, calls, inits };
}

const redirect = (to: string, status = 302): Response =>
  new Response(null, { status, headers: { Location: to } });

const html = (text: string): Response =>
  new Response(text, { status: 200, headers: { "Content-Type": "text/html" } });

describe("checkUrl", () => {
  const blocked = [
    "http://127.0.0.1/",
    "http://10.1.2.3/",
    "http://172.16.0.1/",
    "http://172.31.255.255/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[fe80::1]/",
    "http://[fd00::1]/",
    "http://[fec0::1]/",
    "http://[2002:7f00:1::]/",
    "http://[2002:a9fe:a9fe::]/",
    "http://2130706433/",
    "http://0x7f.1/",
    "http://localhost/",
    "http://LOCALHOST./",
    "http://api.internal/",
    "http://printer.local/",
    "http://intranet/",
    "ftp://example.com/",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "http://example.com:8080/",
    "http://user:pw@example.com/",
    "http://0.0.0.0/",
  ];

  it.each(blocked)("rejects %s as URL_BLOCKED", (raw) => {
    expect(codeOf(() => checkUrl(raw))).toBe("URL_BLOCKED");
  });

  it.each(["not a url", "", "http://"])("rejects %j as URL_INVALID", (raw) => {
    expect(codeOf(() => checkUrl(raw))).toBe("URL_INVALID");
  });

  const accepted = [
    "https://example.com/a?b=c",
    "http://example.com:80/",
    "https://example.com:443/",
    "https://x.example.com:80/",
    "http://93.184.215.14/",
    "http://172.32.0.1/",
    "http://[2606:4700::1]/",
    "http://[2002:5db8:d70e::]/",
  ];

  it.each(accepted)("accepts %s", (raw) => {
    expect(checkUrl(raw)).toBeInstanceOf(URL);
  });

  it("returns the parsed URL with a lowercased host", () => {
    expect(checkUrl("https://Example.COM/a").hostname).toBe("example.com");
  });
});

describe("safeFetch", () => {
  it("sends the DocChatBot user agent and manual redirects", async () => {
    const f = fakeFetch(() => html("<p>ok</p>"));
    await safeFetch("https://example.com/", { fetch: f.fetch });
    const headers = new Headers(f.inits[0]?.headers);
    expect(headers.get("User-Agent")).toBe("DocChatBot/1.0");
    expect(f.inits[0]?.redirect).toBe("manual");
  });

  it("follows 5 redirects and then succeeds", async () => {
    let n = 0;
    const f = fakeFetch(() => {
      n += 1;
      return n <= 5 ? redirect(`https://example.com/hop${n}`) : html("<p>ok</p>");
    });
    const out = await safeFetch("https://example.com/start", { fetch: f.fetch });
    expect(out.status).toBe(200);
    expect(out.url.toString()).toBe("https://example.com/hop5");
    expect(f.calls).toHaveLength(6);
  });

  it("fails with TOO_MANY_REDIRECTS on the 6th redirect", async () => {
    let n = 0;
    const f = fakeFetch(() => {
      n += 1;
      return redirect(`https://example.com/hop${n}`);
    });
    const err = await errorOf(safeFetch("https://example.com/start", { fetch: f.fetch }));
    expect(err.code).toBe("TOO_MANY_REDIRECTS");
    expect(f.calls).toHaveLength(6);
  });

  it("re-checks each redirect and never fetches a private target", async () => {
    const f = fakeFetch(() => redirect("http://10.0.0.1/admin"));
    const err = await errorOf(safeFetch("https://example.com/", { fetch: f.fetch }));
    expect(err.code).toBe("URL_BLOCKED");
    expect(f.calls).toEqual(["https://example.com/"]);
  });

  it("accepts a body of exactly maxBytes", async () => {
    const f = fakeFetch(() => new Response(new Uint8Array(1024), { status: 200 }));
    const out = await safeFetch("https://example.com/", { fetch: f.fetch, maxBytes: 1024 });
    expect(out.bytes.byteLength).toBe(1024);
  });

  it("fails with TOO_LARGE when a streamed body passes maxBytes", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(600));
        controller.enqueue(new Uint8Array(425));
        controller.close();
      },
    });
    const f = fakeFetch(() => new Response(stream, { status: 200 }));
    const err = await errorOf(
      safeFetch("https://example.com/", { fetch: f.fetch, maxBytes: 1024 }),
    );
    expect(err.code).toBe("TOO_LARGE");
  });

  it("fails with TOO_LARGE when Content-Length is above maxBytes", async () => {
    const f = fakeFetch(
      () =>
        new Response(new Uint8Array(10), { status: 200, headers: { "Content-Length": "2048" } }),
    );
    const err = await errorOf(
      safeFetch("https://example.com/", { fetch: f.fetch, maxBytes: 1024 }),
    );
    expect(err.code).toBe("TOO_LARGE");
  });

  it("fails with TIMEOUT when the fetch never answers before the signal aborts", async () => {
    const hang = (async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      })) as typeof fetch;
    const err = await errorOf(safeFetch("https://example.com/", { fetch: hang, timeoutMs: 50 }));
    expect(err.code).toBe("TIMEOUT");
  });

  it("fails with TIMEOUT when the body stalls past the whole-operation timeout", async () => {
    const f = fakeFetch(() => new Response(new ReadableStream<Uint8Array>({}), { status: 200 }));
    const err = await errorOf(safeFetch("https://example.com/", { fetch: f.fetch, timeoutMs: 50 }));
    expect(err.code).toBe("TIMEOUT");
  });

  it("fails with FETCH_FAILED and the status for a 404", async () => {
    const f = fakeFetch(() => new Response("missing", { status: 404 }));
    const err = await errorOf(safeFetch("https://example.com/", { fetch: f.fetch }));
    expect(err.code).toBe("FETCH_FAILED");
    expect(err.message).toContain("404");
  });

  it("fails with FETCH_FAILED without a status when the network call throws", async () => {
    const f = fakeFetch(() => {
      throw new TypeError("network down");
    });
    const err = await errorOf(safeFetch("https://example.com/", { fetch: f.fetch }));
    expect(err.code).toBe("FETCH_FAILED");
    expect(err.message).toBe("The site could not be reached.");
  });

  it("never puts the requested URL or host in an error message", async () => {
    const host = "private-docs.example-host.test";
    const cases: (() => Promise<unknown>)[] = [
      () =>
        safeFetch(`https://${host}/a`, {
          fetch: fakeFetch(() => new Response("", { status: 500 })).fetch,
        }),
      () =>
        safeFetch(`https://${host}/a`, {
          fetch: fakeFetch(() => redirect(`https://${host}/b`)).fetch,
          maxRedirects: 0,
        }),
      () =>
        safeFetch(`https://${host}/a`, {
          fetch: fakeFetch(() => redirect("http://10.0.0.1/")).fetch,
        }),
      () =>
        safeFetch(`https://${host}/a`, {
          fetch: fakeFetch(() => {
            throw new TypeError("down");
          }).fetch,
        }),
      () => safeFetch(`http://127.0.0.1/${host}`, { fetch: fakeFetch(() => html("")).fetch }),
    ];
    for (const run of cases) {
      const err = await errorOf(run());
      expect(err.message).not.toContain(host);
      expect(err.message).not.toContain("example-host");
    }
  });

  it("exports the import limits", () => {
    expect(URL_IMPORT_LIMITS).toEqual({
      maxBytes: 10 * 1024 * 1024,
      timeoutMs: 15_000,
      maxRedirects: 5,
    });
  });
});
