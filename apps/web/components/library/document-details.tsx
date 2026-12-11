import type { DocumentDetail } from "@docchat/shared";
import { SOURCE_LABEL, TYPE_LABEL, formatDate, formatSize } from "./document-table";

/** The facts about the document's file, as a description list. Values are plain text. */
export function DocumentDetails({ detail }: { detail: DocumentDetail }) {
  const items = [
    { label: "Pages", value: detail.pageCount ?? "—" },
    { label: "Size", value: formatSize(detail.sizeBytes) },
    { label: "Type", value: TYPE_LABEL[detail.mime] ?? detail.mime },
    { label: "Version", value: `v${detail.versionNo}` },
    { label: "Uploaded", value: formatDate(detail.createdAt) },
    { label: "Source", value: SOURCE_LABEL[detail.source] },
  ];

  return (
    <dl
      aria-label="Document details"
      className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-3"
    >
      {items.map((item) => (
        <div key={item.label} className="min-w-0">
          <dt className="text-muted-foreground">{item.label}</dt>
          <dd className="font-medium break-words tabular-nums">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}
