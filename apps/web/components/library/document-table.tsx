import Link from "next/link";
import { PROCESSING_STATUSES, type DocumentSummary, type VersionStatus } from "@docchat/shared";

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

const TYPE_LABEL: Record<string, string> = {
  "application/pdf": "PDF",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "DOCX",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "XLSX",
  "application/vnd.ms-excel": "XLS",
  "text/plain": "TXT",
  "text/markdown": "MD",
  "text/csv": "CSV",
  "text/html": "HTML",
};

const SOURCE_LABEL: Record<DocumentSummary["source"], string> = {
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

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const formatDate = (ms: number) => new Date(ms).toLocaleDateString();

const HEAD = "py-2 pr-4 font-medium text-muted-foreground";

export function DocumentTable({ documents }: { documents: DocumentSummary[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[40rem] text-left text-sm">
        <caption className="sr-only">Your documents, with processing status</caption>
        <thead className="border-b">
          <tr>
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
                <Link
                  href={`/documents/${encodeURIComponent(doc.id)}`}
                  className="font-medium underline underline-offset-4"
                >
                  {doc.title}
                </Link>
                <div className="text-xs text-muted-foreground">
                  {TYPE_LABEL[doc.mime] ?? doc.mime} · {SOURCE_LABEL[doc.source]}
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
              <td className="py-3 pr-4 tabular-nums">{formatSize(doc.sizeBytes)}</td>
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
