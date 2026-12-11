import { useEffect, useRef } from "react";
import Link from "next/link";
import { PROCESSING_STATUSES, type DocumentSummary, type VersionStatus } from "@docchat/shared";
import { Button } from "@/components/ui/button";

const STATUS_LABEL: Record<VersionStatus, string> = {
  queued: "Queued",
  parsing: "Reading",
  chunking: "Splitting",
  embedding: "Embedding",
  indexing: "Indexing",
  activating: "Finishing",
  ready: "Ready",
  failed: "Failed",
  superseded: "Superseded",
  purged: "Removed",
};

export const TYPE_LABEL: Record<string, string> = {
  "application/pdf": "PDF",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "DOCX",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "XLSX",
  "application/vnd.ms-excel": "XLS",
  "text/plain": "TXT",
  "text/markdown": "MD",
  "text/csv": "CSV",
  "text/html": "HTML",
};

export const SOURCE_LABEL: Record<DocumentSummary["source"], string> = {
  upload: "Upload",
  url: "URL",
  crawl: "Crawl",
  gdrive: "Google Drive",
  notion: "Notion",
  s3: "S3",
};

export function isProcessing(status: VersionStatus): boolean {
  return (PROCESSING_STATUSES as readonly string[]).includes(status);
}

export function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const formatDate = (ms: number) => new Date(ms).toLocaleDateString();

const HEAD = "py-2 pr-4 font-medium text-muted-foreground";

interface Props {
  documents: DocumentSummary[];
  /** The ids that are selected. Only the shown documents are looked at. */
  selected: ReadonlySet<string>;
  onToggle: (id: string) => void;
  /** The header checkbox: true selects every shown document, false clears them. */
  onToggleAll: (checked: boolean) => void;
  onAsk: (doc: DocumentSummary) => void;
  onReplace: (doc: DocumentSummary) => void;
  onReindex: (doc: DocumentSummary) => void;
  onDelete: (doc: DocumentSummary) => void;
}

export function DocumentTable({
  documents,
  selected,
  onToggle,
  onToggleAll,
  onAsk,
  onReplace,
  onReindex,
  onDelete,
}: Props) {
  const selectAllRef = useRef<HTMLInputElement>(null);
  const selectedShown = documents.filter((doc) => selected.has(doc.id)).length;
  const allShown = selectedShown === documents.length;

  // Indeterminate is a DOM property only: it cannot be set from markup.
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = selectedShown > 0 && !allShown;
  }, [selectedShown, allShown]);

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[40rem] text-left text-sm">
        <caption className="sr-only">Your documents, with processing status</caption>
        <thead className="border-b">
          <tr>
            <th scope="col" className={HEAD}>
              <input
                ref={selectAllRef}
                type="checkbox"
                aria-label="Select all documents"
                className="size-4"
                checked={allShown && documents.length > 0}
                onChange={(event) => onToggleAll(event.target.checked)}
              />
            </th>
            <th scope="col" className={HEAD}>
              Document
            </th>
            <th scope="col" className={HEAD}>
              Status
            </th>
            <th scope="col" className={HEAD}>
              Version
            </th>
            <th scope="col" className={HEAD}>
              Size
            </th>
            <th scope="col" className={HEAD}>
              Pages
            </th>
            <th scope="col" className={HEAD}>
              Updated
            </th>
          </tr>
        </thead>
        <tbody>
          {documents.map((doc) => (
            <tr
              key={doc.id}
              id={`document-${doc.id}`}
              tabIndex={-1}
              className="border-b align-top target:bg-accent"
            >
              <td className="py-3 pr-4">
                <input
                  type="checkbox"
                  aria-label={`Select ${doc.title}`}
                  className="size-4"
                  checked={selected.has(doc.id)}
                  onChange={() => onToggle(doc.id)}
                />
              </td>
              <td className="py-3 pr-4">
                <Link
                  href={`/documents/${encodeURIComponent(doc.id)}`}
                  className="font-medium underline underline-offset-4"
                >
                  {doc.title}
                </Link>
                <div className="text-xs text-muted-foreground">
                  {TYPE_LABEL[doc.mime] ?? doc.mime} · {SOURCE_LABEL[doc.source]}
                </div>
                <div className="-ml-2 mt-1 flex flex-wrap">
                  <Button asChild variant="ghost" size="sm" className="px-2">
                    <Link
                      href={`/documents/${encodeURIComponent(doc.id)}`}
                      aria-label={`View ${doc.title}`}
                    >
                      View
                    </Link>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="px-2"
                    aria-label={`Ask ${doc.title}`}
                    disabled={!doc.hasActiveVersion}
                    onClick={() => onAsk(doc)}
                  >
                    Ask
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="px-2"
                    aria-label={`Replace ${doc.title}`}
                    disabled={isProcessing(doc.status)}
                    onClick={() => onReplace(doc)}
                  >
                    Replace
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="px-2"
                    aria-label={`Re-index ${doc.title}`}
                    disabled={isProcessing(doc.status) || !doc.hasActiveVersion}
                    onClick={() => onReindex(doc)}
                  >
                    Re-index
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="px-2"
                    aria-label={`Delete ${doc.title}`}
                    onClick={() => onDelete(doc)}
                  >
                    Delete
                  </Button>
                </div>
              </td>
              <td className="py-3 pr-4">
                <span className="inline-block rounded-full border px-2 py-0.5 text-xs font-medium">
                  {STATUS_LABEL[doc.status]}
                </span>
                {isProcessing(doc.status) && (
                  <div className="mt-2 flex items-center gap-2">
                    <progress
                      max={100}
                      value={doc.progress}
                      aria-label={`${doc.title} progress`}
                      className="h-2 w-24"
                    />
                    <span className="text-xs tabular-nums">{doc.progress}%</span>
                  </div>
                )}
              </td>
              <td className="py-3 pr-4">v {doc.versionNo}</td>
              <td className="whitespace-nowrap py-3 pr-4 tabular-nums">{formatSize(doc.sizeBytes)}</td>
              <td className="py-3 pr-4 tabular-nums">{doc.pageCount ?? "—"}</td>
              <td className="py-3 pr-4">
                <div>{formatDate(doc.updatedAt)}</div>
                <div className="text-xs text-muted-foreground">
                  Added {formatDate(doc.createdAt)}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
