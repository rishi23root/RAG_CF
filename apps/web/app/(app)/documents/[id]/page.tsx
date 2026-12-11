import Link from "next/link";
import { DocumentHeader } from "@/components/library/document-header";

export default async function DocumentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <>
      <Link href="/documents" className="text-sm font-medium underline underline-offset-4">
        All documents
      </Link>
      <div className="mt-6">
        <DocumentHeader documentId={id} />
      </div>
    </>
  );
}
