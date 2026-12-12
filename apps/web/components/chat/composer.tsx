"use client";

import { LIMITS } from "@docchat/shared";
import { Button } from "@/components/ui/button";

interface Props {
  value: string;
  onChange: (value: string) => void;
  onSend: (question: string) => void;
  sending: boolean;
  disabled: boolean;
}

export function Composer({ value, onChange, onSend, sending, disabled }: Props) {
  function submit() {
    const question = value.trim();
    if (question && !sending && !disabled) onSend(question);
  }

  return (
    <form
      className="mt-auto flex flex-col items-end gap-2 border-t pt-3"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <label htmlFor="question" className="self-start text-sm font-medium">
        Question
      </label>
      <textarea
        id="question"
        rows={3}
        maxLength={LIMITS.maxQuestionChars}
        disabled={disabled}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          // Enter while composing text (IME) picks a candidate; it must not send.
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          submit();
        }}
        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
      />
      <Button type="submit" aria-disabled={sending || disabled || undefined}>
        Ask
      </Button>
    </form>
  );
}
