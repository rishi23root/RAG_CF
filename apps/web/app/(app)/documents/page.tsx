import { Library } from "@/components/library/library";

export default function DocumentsPage() {
  return (
    <>
      <h1 className="text-2xl font-semibold tracking-tight">Your documents</h1>
      <div className="mt-6">
        <Library />
      </div>
    </>
  );
}
