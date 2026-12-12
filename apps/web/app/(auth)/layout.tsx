import type { ReactNode } from "react";
import { ThemeToggle } from "@/components/theme-toggle";

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="grid min-h-dvh">
      <main className="col-start-1 row-start-1 mx-auto flex w-full max-w-sm flex-col justify-center gap-6 px-4 py-16">
        <p className="text-center text-2xl font-semibold tracking-tight">RAG Chat</p>
        {children}
      </main>
      <div className="col-start-1 row-start-1 justify-self-end self-start p-4">
        <ThemeToggle />
      </div>
    </div>
  );
}
