import Link from "next/link";

import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";

import { HowItWorks } from "./how-it-works";
import { Privacy } from "./privacy";

export default function LandingPage() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-col gap-16 px-4 py-10 sm:px-6 md:py-16">
      <div className="flex items-start justify-between gap-4">
      <div className="flex min-w-0 flex-col gap-6">
        <p className="text-sm font-semibold tracking-tight">RAG Chat</p>
        <h1 className="max-w-3xl text-3xl font-semibold tracking-tight text-balance md:text-5xl">
          Ask your documents, and see where each answer came from
        </h1>
        <p className="max-w-2xl text-lg text-muted-foreground">
          Upload your own files or import a web page, then ask questions in plain words. Answers
          come only from your documents and cite the passage they came from. When your documents do
          not support an answer, RAG Chat says so instead of guessing.
        </p>
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-3">
            <Button asChild size="lg">
              <Link href="/sign-up">Sign up</Link>
            </Button>
            <Button asChild size="lg" variant="outline" aria-describedby="reviewer-hint">
              <Link href="/sign-in">Sign in</Link>
            </Button>
          </div>
          <p id="reviewer-hint" className="text-sm text-muted-foreground">
            Reviewers: use the demo login from the submission email.
          </p>
        </div>
      </div>
        <ThemeToggle />
      </div>
      <HowItWorks />
      <Privacy />
    </main>
  );
}
