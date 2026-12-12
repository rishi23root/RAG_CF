"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import type { Conversation } from "@docchat/shared";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { deleteConversation, messageOf, updateConversation } from "./api";

interface Props {
  conversations: Conversation[];
  openId: string | null;
  error: string | null;
  onNew: () => void;
  onChanged: () => Promise<void>;
  onError: (message: string) => void;
}

export function ConversationList({
  conversations,
  openId,
  error,
  onNew,
  onChanged,
  onError,
}: Props) {
  const router = useRouter();
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);

  async function rename(event: FormEvent) {
    event.preventDefault();
    if (!renaming) return;
    const { id, title } = renaming;
    setRenaming(null);
    if (!title.trim()) return;
    try {
      await updateConversation(id, { title });
      await onChanged();
    } catch (err) {
      onError(messageOf(err));
    }
  }

  async function remove(conversation: Conversation) {
    if (!window.confirm(`Delete the conversation "${conversation.title}"?`)) return;
    try {
      await deleteConversation(conversation.id);
      if (conversation.id === openId) router.push("/chat");
      await onChanged();
    } catch (err) {
      onError(messageOf(err));
    }
  }

  return (
    <nav
      aria-label="Conversations"
      className="flex shrink-0 flex-col gap-2 sm:w-56 lg:sticky lg:top-0 lg:max-h-[calc(100dvh-6.5rem)] lg:overflow-y-auto lg:pr-3"
    >
      <Button asChild variant="outline" size="sm">
        <Link href="/chat" onClick={onNew}>
          New chat
        </Link>
      </Button>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <ul className="flex flex-col gap-2">
        {conversations.map((c) => (
          <li key={c.id} className="rounded-md border p-2 text-sm">
            {renaming?.id === c.id ? (
              <form onSubmit={(event) => void rename(event)}>
                <Input
                  autoFocus
                  aria-label="Conversation title"
                  maxLength={200}
                  value={renaming.title}
                  onChange={(event) => setRenaming({ id: c.id, title: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setRenaming(null);
                  }}
                />
              </form>
            ) : (
              <>
                <Link
                  href={`/chat/${c.id}`}
                  aria-current={c.id === openId ? "page" : undefined}
                  className="block truncate aria-[current=page]:font-semibold"
                >
                  {c.title}
                </Link>
                <div className="flex gap-3">
                  <Button
                    type="button"
                    variant="link"
                    className="h-auto p-0 text-xs"
                    aria-label={`Rename ${c.title}`}
                    onClick={() => setRenaming({ id: c.id, title: c.title })}
                  >
                    Rename
                  </Button>
                  <Button
                    type="button"
                    variant="link"
                    className="h-auto p-0 text-xs"
                    aria-label={`Delete ${c.title}`}
                    onClick={() => void remove(c)}
                  >
                    Delete
                  </Button>
                </div>
              </>
            )}
          </li>
        ))}
      </ul>
    </nav>
  );
}
