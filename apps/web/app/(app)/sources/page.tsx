import { SourceList } from "@/components/sources/source-list";

export default function SourcesPage() {
  return (
    <>
      <h1 className="text-2xl font-semibold tracking-tight">Your sources</h1>
      <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
        Files you upload are listed under Uploads. Add a page address to import a web page.
      </p>
      <div className="mt-6">
        <SourceList />
      </div>
    </>
  );
}
