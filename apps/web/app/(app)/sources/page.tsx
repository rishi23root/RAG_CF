import { SourceList } from "@/components/sources/source-list";

export default function SourcesPage() {
  return (
    <>
      <h1 className="text-2xl font-semibold tracking-tight">Your sources</h1>
      <div className="mt-6">
        <SourceList />
      </div>
    </>
  );
}
