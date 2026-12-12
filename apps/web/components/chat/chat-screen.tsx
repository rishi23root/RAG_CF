"use client";

import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Conversation, DocumentSummary, Scope } from "@docchat/shared";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { listDocuments } from "@/components/library/api";
import { takePendingQuestion } from "@/components/library/pending-question";
import {
  ChatFailure,
  createConversation,
  getConversation,
  listConversations,
  messageOf,
  updateConversation,
} from "./api";
import { failed, streamAnswer } from "./ask";
import { Composer } from "./composer";
import { ConversationList } from "./conversation-list";
import { MessageList } from "./message-list";
import { ScopeSelector } from "./scope-selector";
import { Suggestions } from "./suggestions";
import { fromHistory, newMessage, type ChatMessage } from "./types";

const toScope = (ids: string[]): Scope => (ids.length ? { documentIds: ids } : { all: true });
const fromScope = (scope: Scope): string[] => ("all" in scope ? [] : scope.documentIds);

export function ChatScreen() {
  const path = usePathname();
  const pathId = /^\/chat\/([^/]+)/.exec(path)?.[1] ?? null;

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [scope, setScope] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [scopeError, setScopeError] = useState<string | null>(null);

  // The conversation on screen. `epoch` changes with it, so late replies for the old one are dropped.
  const shownId = useRef<string | null>(null);
  const epoch = useRef(0);
  const abort = useRef<AbortController | null>(null);
  const sending = useRef(false);
  const savedScope = useRef<string[]>([]);
  const saves = useRef<Promise<void>>(Promise.resolve());
  const keys = useRef(0);

  const reloadList = useCallback(async () => {
    try {
      setConversations(await listConversations());
      setListError(null);
    } catch (err) {
      setListError(messageOf(err));
    }
  }, []);

  const reloadDocuments = useCallback(async () => {
    try {
      setDocuments(await listDocuments());
    } catch (err) {
      setScopeError(messageOf(err));
    }
  }, []);

  useEffect(() => {
    void reloadList();
    void reloadDocuments();
  }, [reloadList, reloadDocuments]);

  const reset = useCallback(() => {
    epoch.current += 1;
    abort.current?.abort();
    sending.current = false;
    savedScope.current = [];
    setMessages([]);
    setScope([]);
    setDraft("");
    setBusy(false);
    setLoading(false);
    setLoadError(null);
    setScopeError(null);
  }, []);

  useEffect(() => {
    if (pathId === shownId.current) return;
    shownId.current = pathId;
    reset();
    if (!pathId) return;
    const current = epoch.current;
    const first = takePendingQuestion(pathId);
    setLoading(true);
    getConversation(pathId)
      .then((detail) => {
        if (current !== epoch.current) return;
        savedScope.current = fromScope(detail.conversation.scope);
        setScope(savedScope.current);
        setMessages(detail.messages.map(fromHistory));
        if (first) void ask(first);
      })
      .catch((err: unknown) => {
        if (current !== epoch.current) return;
        const missing = err instanceof ChatFailure && err.status === 404;
        setLoadError(missing ? "Conversation not found." : messageOf(err));
      })
      .finally(() => {
        if (current === epoch.current) setLoading(false);
      });
  }, [pathId, reset]);

  function changeScope(ids: string[]) {
    setScope(ids);
    setScopeError(null);
    const id = shownId.current;
    if (!id) return; // sent with the first question
    const current = epoch.current;
    // Chained, so saves reach the server in the order they were made.
    saves.current = saves.current.then(async () => {
      try {
        await updateConversation(id, { scope: toScope(ids) });
        if (current === epoch.current) savedScope.current = ids;
      } catch (err) {
        if (current !== epoch.current) return;
        setScope(savedScope.current);
        setScopeError(messageOf(err));
      }
    });
  }

  async function ask(question: string) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setDraft("");
    const current = epoch.current;
    const controller = new AbortController();
    abort.current = controller;
    const key = `new-${++keys.current}`;
    const answerKey = `${key}-answer`;
    setMessages((list) => [
      ...list,
      newMessage({ key, role: "user", content: question }),
      newMessage({
        key: answerKey,
        role: "assistant",
        busy: true,
        stage: "Sending your question…",
      }),
    ]);
    const update = (change: (message: ChatMessage) => ChatMessage) => {
      if (current !== epoch.current) return;
      setMessages((list) => list.map((m) => (m.key === answerKey ? change(m) : m)));
    };
    try {
      let id = shownId.current;
      if (!id) {
        const created = await createConversation(toScope(scope));
        if (current !== epoch.current) return;
        id = created.id;
        // Marked as shown before the URL changes, so nothing is refetched and the stream is kept.
        shownId.current = id;
        savedScope.current = scope;
        window.history.replaceState(null, "", `/chat/${id}`);
        void reloadList();
      } else {
        await saves.current;
        if (current !== epoch.current) return;
      }
      await streamAnswer(id, question, controller.signal, update);
    } catch (err) {
      update((m) => failed(m, err));
    } finally {
      if (current === epoch.current) {
        sending.current = false;
        setBusy(false);
        void reloadList();
      }
    }
  }

  const empty = !loading && !loadError && messages.length === 0;

  return (
    <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
      <ConversationList
        conversations={conversations}
        openId={pathId}
        error={listError}
        onNew={() => {
          // Already on /chat: the path will not change, so clear here.
          if (!pathId) reset();
        }}
        onChanged={reloadList}
        onError={setListError}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-4 rounded-xl border bg-card p-4 text-card-foreground shadow-sm sm:p-5">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Chat</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Answers use only the documents in the scope below, and each one cites its passage.
          </p>
        </div>
        <ScopeSelector
          selected={scope}
          documents={documents}
          disabled={busy || loading || loadError !== null}
          error={scopeError}
          onChange={changeScope}
          onOpen={reloadDocuments}
        />
        {loading && <p className="text-muted-foreground">Loading the conversation…</p>}
        {loadError && (
          <Alert variant="destructive">
            <AlertDescription>{loadError}</AlertDescription>
          </Alert>
        )}
        {empty && (
          <div className="flex flex-col items-start gap-3 rounded-lg border border-dashed bg-background px-4 py-6">
            <p className="text-foreground">Ask a question about your documents.</p>
            <Suggestions documents={documents} onPick={setDraft} />
          </div>
        )}
        <MessageList messages={messages} />
        <Composer
          value={draft}
          onChange={setDraft}
          onSend={(question) => void ask(question)}
          sending={busy}
          disabled={loading || loadError !== null}
        />
      </div>
    </div>
  );
}
