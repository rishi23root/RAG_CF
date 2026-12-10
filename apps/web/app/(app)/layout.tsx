import { redirect } from "next/navigation";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { getSessionCookie } from "better-auth/cookies";
import { SignOutButton } from "@/components/auth/sign-out-button";

export const dynamic = "force-dynamic";

// Optimistic check only: it looks for the session cookie. The API validates the session on every data request.
export default async function AppLayout({ children }: { children: ReactNode }) {
  if (!getSessionCookie(await headers())) redirect("/sign-in");
  return (
    <div className="min-h-dvh">
      <header className="flex items-center justify-between border-b px-6 py-3">
        <span className="text-lg font-semibold tracking-tight">DocChat</span>
        <SignOutButton />
      </header>
      <main className="mx-auto max-w-3xl px-6 py-8">{children}</main>
    </div>
  );
}
