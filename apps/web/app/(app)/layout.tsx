import Link from "next/link";
import { redirect } from "next/navigation";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { getSessionCookie } from "better-auth/cookies";
import { AppNav } from "@/components/auth/app-nav";
import { SignOutButton } from "@/components/auth/sign-out-button";

export const dynamic = "force-dynamic";

// Optimistic check only: it looks for the session cookie. The API validates the session on every data request.
export default async function AppLayout({ children }: { children: ReactNode }) {
  if (!getSessionCookie(await headers())) redirect("/sign-in");
  return (
    <div className="min-h-dvh">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b px-6 py-3">
        <Link
          href="/documents"
          className="rounded-sm text-lg font-semibold tracking-tight outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          RAG Chat
        </Link>
        <AppNav />
        <SignOutButton />
      </header>
      <main className="mx-auto max-w-3xl px-6 py-8">{children}</main>
    </div>
  );
}
