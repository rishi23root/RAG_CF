import { describe, expect, it } from "vitest";
import type { ChatEvent, Citation } from "../packages/shared/src/chat-events";
import { CookieJar, foldAnswer } from "./client";

const citation: Citation = {
  n: 1,
  documentId: "DOC1",
  versionId: "VER1",
  versionNo: 2,
  title: "handbook.md",
  pageStart: null,
  pageEnd: null,
  chunkId: "CH1",
  kind: "text",
  snippet: "Leave is 25 days.",
  source: "text",
};

const token = (text: string): ChatEvent => ({ event: "token", data: { text } });
const status = (stage: "retrieving" | "reranking" | "answering"): ChatEvent => ({ event: "status", data: { stage } });
const verdict = (data: Extract<ChatEvent, { event: "verdict" }>["data"]): ChatEvent => ({ event: "verdict", data });
const done: ChatEvent = { event: "done", data: { messageId: "M1" } };

describe("foldAnswer", () => {
  it("joins the streamed tokens when the verdict has no content", () => {
    const folded = foldAnswer([
      status("answering"),
      token("Leave is "),
      token("25 days [1]."),
      verdict({ status: "answered" }),
      done,
    ]);
    expect(folded.status).toBe("answered");
    expect(folded.answer).toBe("Leave is 25 days [1].");
    expect(folded.lowConfidence).toBe(false);
    expect(folded.unverified).toBe(false);
  });

  it("clears the draft when a second answering stage starts, so only the regenerated text remains", () => {
    const folded = foldAnswer([
      status("answering"),
      token("Leave is 30 days."),
      status("answering"),
      token("Leave is 25 days [1]."),
      verdict({ status: "answered" }),
    ]);
    expect(folded.answer).toBe("Leave is 25 days [1].");
  });

  it("prefers the verdict content over the draft when they differ", () => {
    const folded = foldAnswer([
      status("answering"),
      token("Leave is 25 days [2]."),
      verdict({ status: "answered", content: "Leave is 25 days [1]." }),
    ]);
    expect(folded.answer).toBe("Leave is 25 days [1].");
  });

  it("keeps the citations of the last citations event", () => {
    const folded = foldAnswer([
      { event: "citations", data: { citations: [citation] } },
      verdict({ status: "answered" }),
    ]);
    expect(folded.citations).toEqual([citation]);
  });

  it("reports a refusal with its unverified reason and low confidence", () => {
    const folded = foldAnswer([
      token("Leave is 99 days."),
      verdict({ status: "refused", reason: "unverified", lowConfidence: true }),
    ]);
    expect(folded.status).toBe("refused");
    expect(folded.unverified).toBe(true);
    expect(folded.lowConfidence).toBe(true);
  });

  it("reports a partial answer as partial", () => {
    const folded = foldAnswer([token("Part one."), verdict({ status: "partial", lowConfidence: true })]);
    expect(folded.status).toBe("partial");
    expect(folded.answer).toBe("Part one.");
  });

  it("is an error when an error event arrives, even after a verdict", () => {
    const folded = foldAnswer([
      token("Leave is 25 days [1]."),
      verdict({ status: "answered" }),
      { event: "error", data: { error: { code: "LLM_ERROR", message: "x", requestId: "r" } } },
    ]);
    expect(folded.status).toBe("error");
    expect(folded.answer).toBe("");
    expect(folded.citations).toEqual([]);
  });

  it("is an error when the stream ends with no verdict", () => {
    const folded = foldAnswer([status("answering"), token("Leave is")]);
    expect(folded.status).toBe("error");
    expect(folded.answer).toBe("");
  });

  it("is an error for an empty stream", () => {
    expect(foldAnswer([]).status).toBe("error");
  });
});

describe("CookieJar", () => {
  function headersWith(...setCookie: string[]): Headers {
    const headers = new Headers();
    for (const line of setCookie) headers.append("set-cookie", line);
    return headers;
  }

  it("sends the name=value pairs of every Set-Cookie line, ignoring attributes", () => {
    const jar = new CookieJar();
    jar.absorb(
      headersWith(
        "__Secure-better-auth.session_token=abc.def==; Path=/; HttpOnly; Secure; SameSite=Lax",
        "docchat_turnstile=n.s; HttpOnly; Secure; SameSite=Strict; Path=/api/auth; Max-Age=300",
      ),
    );
    expect(jar.header()).toBe("__Secure-better-auth.session_token=abc.def==; docchat_turnstile=n.s");
  });

  it("keeps the last value for a name and drops a cookie cleared with Max-Age=0", () => {
    const jar = new CookieJar();
    jar.absorb(headersWith("a=1; Path=/", "b=2; Path=/"));
    jar.absorb(headersWith("a=3; Path=/", "b=; Path=/; Max-Age=0"));
    expect(jar.header()).toBe("a=3");
  });

  it("is empty before any response", () => {
    expect(new CookieJar().header()).toBe("");
  });
});
