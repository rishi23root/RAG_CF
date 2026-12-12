import { EventEmitter } from "node:events";
import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestLog } from "./request-log";

// Fake request and response: requestLog only reads method, header, route, baseUrl, ctx, locals and
// statusCode, and listens for finish and close on the response.

function fakeRequest(method: string): Request {
  return { method, baseUrl: "", header: () => undefined } as unknown as Request;
}

function fakeResponse(): Response & EventEmitter {
  const res = new EventEmitter() as Response & EventEmitter;
  Object.assign(res, { locals: {}, statusCode: 200, setHeader: () => {} });
  return res;
}

/** Runs the middleware, then ends the response the way Express does. */
function serve(method: string): { res: Response & EventEmitter } {
  const res = fakeResponse();
  requestLog(fakeRequest(method), res, () => {});
  return { res };
}

function httpRequestLines(spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return spy.mock.calls
    .map((args) => String(args[0]))
    .filter((line) => line.includes('"event":"http.request"'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("requestLog method field", () => {
  let spy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    spy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs a normal GET with its method", () => {
    const { res } = serve("GET");
    res.emit("finish");
    expect(httpRequestLines(spy)).toEqual([expect.objectContaining({ method: "GET" })]);
  });

  it("logs a 300-character custom method as OTHER and does not throw from the response event", () => {
    const { res } = serve("M".repeat(300));
    expect(() => res.emit("finish")).not.toThrow();
    expect(httpRequestLines(spy)).toEqual([expect.objectContaining({ method: "OTHER" })]);
  });

  it("logs a lower-case method as OTHER", () => {
    const { res } = serve("get");
    res.emit("finish");
    expect(httpRequestLines(spy)).toEqual([expect.objectContaining({ method: "OTHER" })]);
  });

  it("never throws from a response event, even when the log write fails", () => {
    spy.mockImplementation(() => {
      throw new Error("write failed");
    });
    const { res } = serve("GET");
    expect(() => res.emit("close")).not.toThrow();
  });
});
