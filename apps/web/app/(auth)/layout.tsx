import type { ReactNode } from "react";

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-sm flex-col justify-center gap-6 px-4 py-8">
      <p className="text-center text-2xl font-semibold tracking-tight">RAG Chat</p>
      {children}
    </main>
  );
}
