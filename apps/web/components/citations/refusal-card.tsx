import type { Citation } from "@/components/chat/events";
import { Card, CardContent } from "@/components/ui/card";
import { pageLabel } from "./pages";
import { WebSource } from "./web-source";

export function RefusalCard({
  citations,
  unverified,
  stored,
}: {
  citations: Citation[];
  unverified: boolean;
  /** The server's saved wording. A live refusal has none. */
  stored: string;
}) {
  return (
    <Card className="gap-3 py-4 text-sm">
      <CardContent className="flex flex-col gap-3 px-4">
        <h2 className="font-semibold">
          {stored ||
            (unverified
              ? "I found related passages but couldn't verify an answer."
              : "I couldn't find this in your documents.")}
        </h2>
        {citations.length > 0 && (
          <section className="flex flex-col gap-2">
            <h3 className="font-medium">Closest passages (not an answer)</h3>
            <ul className="flex flex-col gap-2">
              {citations.slice(0, 3).map((c) => (
                <li key={c.chunkId} className="border-l-2 pl-3">
                  <p className="text-xs text-muted-foreground">
                    {[c.title, `v${c.versionNo}`, pageLabel(c)].filter(Boolean).join(" · ")}
                  </p>
                  <WebSource citation={c} className="text-xs" />
                  <p className="whitespace-pre-wrap">{c.snippet}</p>
                </li>
              ))}
            </ul>
          </section>
        )}
        <p className="text-muted-foreground">
          Try rephrasing, or check which documents are selected.
        </p>
      </CardContent>
    </Card>
  );
}
