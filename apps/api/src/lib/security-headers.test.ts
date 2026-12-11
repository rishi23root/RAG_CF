import { describe, expect, it } from "vitest";
import { SECURITY_HEADERS, withSecurityHeaders } from "./security-headers";

const readAll = async (response: Response): Promise<string> => new Response(response.body).text();

describe("withSecurityHeaders", () => {
  it("sets every security header on a response", () => {
    const out = withSecurityHeaders(new Response("ok"));
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      expect(out.headers.get(name)).toBe(value);
    }
    expect(Object.keys(SECURITY_HEADERS).sort()).toEqual(
      [
        "Content-Security-Policy",
        "Cross-Origin-Opener-Policy",
        "Permissions-Policy",
        "Referrer-Policy",
        "Strict-Transport-Security",
        "X-Content-Type-Options",
        "X-Frame-Options",
      ].sort(),
    );
    expect(out.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(out.headers.get("Referrer-Policy")).toBe("same-origin");
    expect(out.headers.get("X-Frame-Options")).toBe("DENY");
    expect(out.headers.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=(), payment=()");
    expect(out.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
    expect(out.headers.get("Strict-Transport-Security")).toBe("max-age=86400");
  });

  it("builds a CSP that frames nothing and loads only self and the Turnstile host", () => {
    const csp = withSecurityHeaders(new Response("ok")).headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("https://challenges.cloudflare.com");
    const hosts = csp.match(/https?:\/\/[^\s;]+/g) ?? [];
    expect(hosts).toEqual(["https://challenges.cloudflare.com", "https://challenges.cloudflare.com"]);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("upgrade-insecure-requests");
    expect(csp.split("; ").length).toBeGreaterThan(10);
  });

  it("keeps the status, body and existing headers", async () => {
    const original = new Response("hello", { status: 201, headers: { "X-Custom": "kept", "Content-Type": "text/plain" } });
    const out = withSecurityHeaders(original);
    expect(out.status).toBe(201);
    expect(out.headers.get("X-Custom")).toBe("kept");
    expect(out.headers.get("Content-Type")).toBe("text/plain");
    expect(await readAll(out)).toBe("hello");
  });

  it("overwrites a security header that is already present", () => {
    const out = withSecurityHeaders(new Response("ok", { headers: { "X-Frame-Options": "SAMEORIGIN" } }));
    expect(out.headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("keeps a response's own CSP (the user-file sandbox) and still sets the other headers", () => {
    const own = "default-src 'none'; sandbox";
    const out = withSecurityHeaders(new Response("file", { headers: { "Content-Security-Policy": own } }));
    expect(out.headers.get("Content-Security-Policy")).toBe(own);
    expect(out.headers.get("X-Frame-Options")).toBe("DENY");
    expect(out.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(out.headers.get("Strict-Transport-Security")).toBe("max-age=86400");
    expect(out.headers.get("Referrer-Policy")).toBe("same-origin");
  });

  it("passes a streamed body through without reading it", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("event: token\n"));
        controller.enqueue(encoder.encode("data: 1\n\n"));
        controller.close();
      },
    });
    const out = withSecurityHeaders(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }));
    expect(out.headers.get("Content-Type")).toBe("text/event-stream");
    expect(await readAll(out)).toBe("event: token\ndata: 1\n\n");
  });
});
