"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authClient } from "./auth-client";
import { FormMessage } from "./form-message";
import { requestIdOf } from "./request-id";
import { Turnstile } from "./turnstile";
import { useFormMessage } from "./use-form-message";

const RATE_LIMITED = "Too many attempts. Wait a minute and try again.";

export function SignInForm({ siteKey }: { siteKey: string }) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [needsCheck, setNeedsCheck] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [resetKey, setResetKey] = useState(0);
  const [pending, setPending] = useState(false);
  const { message, requestId, setMessage, regionRef } = useFormMessage();

  function fail(text: string, id: string | null = null) {
    setMessage(null);
    setTimeout(() => setMessage(text, id), 0);
  }

  function resetWidget() {
    setToken(null);
    setResetKey((k) => k + 1);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (needsCheck && !token) {
      fail("Please complete the check, then sign in again.");
      return;
    }
    setPending(true);
    setMessage(null);
    try {
      if (needsCheck && token) {
        const pass = await fetch("/api/auth-ext/turnstile", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token }),
        });
        resetWidget();
        if (!pass.ok) {
          const body: unknown = await pass.json().catch(() => null);
          fail(
            pass.status === 429 ? RATE_LIMITED : "The check failed. Please try again.",
            requestIdOf(body, pass.headers.get("x-request-id")),
          );
          return;
        }
      }
      const seen = { header: null as string | null };
      const { error } = await authClient.signIn.email({ email, password }, {
        onError(context) {
          seen.header = context.response.headers.get("x-request-id");
        },
      });
      if (!error) {
        router.replace("/documents");
        return;
      }
      const id = requestIdOf(error, seen.header);
      if (error.code === "TURNSTILE_REQUIRED") {
        setNeedsCheck(true);
        fail("Please complete the check, then sign in again.", id);
      } else if (error.status === 429) {
        fail(RATE_LIMITED, id);
      } else {
        fail("Email or password is incorrect.", id);
      }
    } catch {
      fail("Something went wrong. Please try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <Label htmlFor="email">Email</Label>
        <Input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="password">Password</Label>
        <Input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>
      {needsCheck ? <Turnstile siteKey={siteKey} onToken={setToken} resetKey={resetKey} /> : null}
      <FormMessage message={message} requestId={requestId} regionRef={regionRef} />
      <Button type="submit" disabled={pending}>
        {pending ? "Signing in..." : "Sign in"}
      </Button>
      <p className="text-sm text-muted-foreground">
        New to RAG Chat?{" "}
        <Link href="/sign-up" className="underline underline-offset-4">
          Create an account
        </Link>
      </p>
    </form>
  );
}
