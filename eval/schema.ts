import { z } from "zod";

export const GoldSchema = z.strictObject({
  doc: z.string(),
  page: z.int().positive().optional(),
  contains: z.string().min(1),
});

export const GoldenItemSchema = z
  .strictObject({
    id: z.string().min(1),
    category: z.enum(["text", "table", "multi", "unanswerable", "version"]),
    question: z.string().min(1).max(2000),
    gold: z.array(GoldSchema),
    expect: z.array(z.string().min(1)),
    reject: z.array(z.string().min(1)).default([]),
  })
  .superRefine((item, ctx) => {
    if (item.category === "unanswerable") {
      if (item.gold.length > 0) {
        ctx.addIssue({ code: "custom", path: ["gold"], message: "an unanswerable item has no gold" });
      }
      if (item.expect.length > 0) {
        ctx.addIssue({ code: "custom", path: ["expect"], message: "an unanswerable item has no expect" });
      }
      return;
    }
    if (item.gold.length < 1) {
      ctx.addIssue({ code: "custom", path: ["gold"], message: "an answerable item needs at least one gold entry" });
    }
    if (item.expect.length < 1) {
      ctx.addIssue({ code: "custom", path: ["expect"], message: "an answerable item needs at least one expect value" });
    }
    if (item.category === "multi" && item.gold.length < 2) {
      ctx.addIssue({ code: "custom", path: ["gold"], message: "a multi item needs at least two gold entries" });
    }
    if (item.category === "version" && item.reject.length < 1) {
      ctx.addIssue({ code: "custom", path: ["reject"], message: "a version item needs at least one reject value" });
    }
  });

export type GoldenItem = z.infer<typeof GoldenItemSchema>;

// Parses golden.jsonl text. Blank lines are skipped; a bad line throws an Error naming its line number.
export function parseGolden(jsonl: string): GoldenItem[] {
  const items: GoldenItem[] = [];
  jsonl.split("\n").forEach((raw, index) => {
    const lineNo = index + 1;
    if (raw.trim() === "") return;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error(`golden.jsonl line ${lineNo}: not valid JSON`);
    }
    const parsed = GoldenItemSchema.safeParse(value);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "item"}: ${issue.message}`)
        .join("; ");
      throw new Error(`golden.jsonl line ${lineNo}: ${detail}`);
    }
    items.push(parsed.data);
  });
  if (items.length === 0) throw new Error("golden.jsonl has no items");
  return items;
}
