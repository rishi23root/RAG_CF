import type { Metadata } from "next";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { SignInForm } from "@/components/auth/sign-in-form";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Sign in | RAG Chat" };

export default async function Page() {
  const { env } = await getCloudflareContext({ async: true });
  return (
    <Card>
      <CardHeader>
        <h1 className="leading-none font-semibold">Sign in</h1>
        <CardDescription>Welcome back.</CardDescription>
      </CardHeader>
      <CardContent>
        <SignInForm siteKey={env.TURNSTILE_SITE_KEY} />
      </CardContent>
    </Card>
  );
}
