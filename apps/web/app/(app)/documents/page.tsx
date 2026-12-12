import { Library } from "@/components/library/library";

export default function DocumentsPage() {
  return (
    <>
      <h1 className="text-2xl font-semibold tracking-tight">Your documents</h1>
      <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
        Upload a file, wait until it says Ready, then open Chat and ask a question. Each answer
        cites the passage it came from.
      </p>
      <div className="mt-6">
        <Library />
      </div>
    </>
  );
}
