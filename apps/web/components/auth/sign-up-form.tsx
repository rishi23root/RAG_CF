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

export function SignUpForm({ siteKey }: { siteKey: string }) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [resetKey, setResetKey] = useState(0);
  const [pending, setPending] = useState(false);
  const { message, requestId, setMessage, regionRef } = useFormMessage();

  function fail(text: string, id: string | null = null) {
    setMessage(null);
    // Re-set on the next tick so focus moves even when the same message repeats.
    setTimeout(() => setMessage(text, id), 0);
    setToken(null);
    setResetKey((k) => k + 1);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || pending) return;
    setPending(true);
    setMessage(null);
    try {
      const pass = await fetch("/api/auth-ext/turnstile", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (!pass.ok) {
        const body: unknown = await pass.json().catch(() => null);
        fail(
          pass.status === 429 ? "Too many attempts. Wait a minute and try again." : "The check failed. Please try again.",
          requestIdOf(body, pass.headers.get("x-request-id")),
        );
        return;
      }
      const name = email.split("@")[0] || email;
      const seen = { header: null as string | null };
      const { error } = await authClient.signUp.email({ email, password, name }, {
        onError(context) {
          seen.header = context.response.headers.get("x-request-id");
        },
      });
      if (error) {
        fail(
          error.status === 429
            ? "Too many attempts. Wait a minute and try again."
            : (error.message ?? "Could not create the account."),
          requestIdOf(error, seen.header),
        );
        return;
      }
      router.replace("/documents");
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
          autoComplete="new-password"
          required
          minLength={10}
          aria-describedby="password-hint"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <p id="password-hint" className="text-sm text-muted-foreground">
          At least 10 characters
        </p>
      </div>
      <Turnstile siteKey={siteKey} onToken={setToken} resetKey={resetKey} />
      <FormMessage message={message} requestId={requestId} regionRef={regionRef} />
      <Button type="submit" disabled={!token || pending}>
        {pending ? "Creating account..." : "Create account"}
      </Button>
      <p className="text-sm text-muted-foreground">
        Already have an account?{" "}
        <Link href="/sign-in" className="underline underline-offset-4">
          Sign in
        </Link>
      </p>
    </form>
  );
}
