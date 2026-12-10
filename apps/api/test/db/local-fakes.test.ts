import { describe, expect, it } from "vitest";
import { buildAnswerMessages, REWRITE_PROMPT, verifyAnswer, type PromptSource } from "@docchat/rag";
import { LocalSourceChatModel } from "../../src/lib/local-fakes";

const model = new LocalSourceChatModel();

function source(n: number, text: string): PromptSource {
  return { n, title: "Refund policy", versionNo: 1, pageStart: null, pageEnd: null, kind: "text", text };
}

/** The reply to a question over these sources, as the answer route sends it. */
async function answerFor(sources: PromptSource[]): Promise<string> {
  return model.complete({ messages: buildAnswerMessages("How long is the refund window?", sources), maxTokens: 700, temperature: 0.1 });
}

describe("LocalSourceChatModel answers", () => {
  it("skips the heading of a markdown document and cites the first prose sentence", async () => {
    const doc = "# Refund policy\n\nThe refund window for annual plans is 30 days from purchase. Support is by email.";
    const reply = await answerFor([source(1, doc)]);
    expect(reply).toBe("The refund window for annual plans is 30 days from purchase. [1]");
    // The reply is a grounded, cited answer, not a heading.
    expect(verifyAnswer(reply, [{ n: 1, text: doc }]).verdict).toBe("answered");
  });

  it("skips table rows and separator rows", async () => {
    const doc = "## Plans\n\n| Plan | Window |\n|---|---|\n| Annual | 30 days |\n\nThe refund window for annual plans is 30 days from purchase.";
    expect(await answerFor([source(1, doc)])).toBe("The refund window for annual plans is 30 days from purchase. [1]");
  });

  it("reads list items as prose and skips a bare list marker", async () => {
    const doc = "-\n- The refund window for annual plans is 30 days from purchase.";
    expect(await answerFor([source(1, doc)])).toBe("The refund window for annual plans is 30 days from purchase. [1]");
  });

  it("answers NOT_FOUND when source [1] has no prose", async () => {
    expect(await answerFor([source(1, "# Refund policy\n\n| a | b |\n|---|---|")])).toBe("NOT_FOUND");
  });

  it("reads only source [1], not the sources after it", async () => {
    const reply = await answerFor([source(1, "# Heading only"), source(2, "Shipping takes five days.")]);
    expect(reply).toBe("NOT_FOUND");
  });

  it("returns the question as the rewrite", async () => {
    const reply = await model.complete({
      messages: [
        { role: "system", content: REWRITE_PROMPT },
        { role: "user", content: "Conversation:\nUser: hi\n\nLast user question: and monthly?" },
      ],
    });
    expect(reply).toBe("and monthly?");
  });
});
