"use client";

import { useEffect, useState } from "react";
import type { DocumentSummary } from "@docchat/shared";
import { Button } from "@/components/ui/button";
import { suggestedQuestions } from "./api";

export function Suggestions({
  documents,
  onPick,
}: {
  documents: DocumentSummary[] | null;
  onPick: (question: string) => void;
}) {
  const [questions, setQuestions] = useState<string[]>([]);
  const ids = (documents ?? [])
    .filter((d) => d.status === "ready")
    .slice(0, 3)
    .map((d) => d.id)
    .join(",");

  useEffect(() => {
    if (!ids) return;
    let stale = false;
    Promise.all(ids.split(",").map(suggestedQuestions))
      .then((lists) => {
        if (!stale) setQuestions([...new Set(lists.flat())].slice(0, 4));
      })
      .catch(() => undefined); // suggestions are optional
    return () => {
      stale = true;
    };
  }, [ids]);

  return (
    <div className="flex flex-col items-start gap-2">
      {questions.map((question) => (
        <Button
          key={question}
          type="button"
          variant="outline"
          size="sm"
          className="h-auto py-1 text-left whitespace-normal"
          onClick={() => onPick(question)}
        >
          {question}
        </Button>
      ))}
    </div>
  );
}
