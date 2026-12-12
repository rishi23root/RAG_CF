import type { Metadata } from "next";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { SignUpForm } from "@/components/auth/sign-up-form";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Sign up | RAG Chat" };

export default async function Page() {
  const { env } = await getCloudflareContext({ async: true });
  return (
    <Card>
      <CardHeader>
        <h1 className="leading-none font-semibold">Create your account</h1>
        <CardDescription>Sign up to ask questions about your own documents.</CardDescription>
      </CardHeader>
      <CardContent>
        <SignUpForm siteKey={env.TURNSTILE_SITE_KEY} />
      </CardContent>
    </Card>
  );
}
