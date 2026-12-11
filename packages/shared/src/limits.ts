/** User-visible limits (SRS FR-12, 4.4). Change here only. */
export const LIMITS = {
  maxFileBytes: 25 * 1024 * 1024,
  maxPdfPages: 300,
  maxDocumentsPerWorkspace: 50,
  maxWorkspaceBytes: 500 * 1024 * 1024,
  maxUploadBatch: 10,
  maxQuestionChars: 2000,
  maxScopeDocuments: 20,
  maxUrlImportBytes: 10 * 1024 * 1024,
  maxCrawlPages: 25,
  maxCrawlDepth: 2,
} as const;

/** Ingestion step sizes (SRS 5.3, 5.6, NFR-35, FR-24). Change here only. */
export const INGEST_LIMITS = {
  pagesPerStep: 25,
  embedBatch: 32,
  upsertBatch: 500,
  insertBatch: 100,
  visibilityMaxMs: 10 * 60 * 1000,
  visibilityFirstDelayMs: 5_000,
  visibilityMaxDelayMs: 120_000,
  visibilitySample: 20,
  maxStepResultBytes: 1024 * 1024,
} as const;

/** File extensions the upload accepts (SRS FR-11). */
export const ACCEPTED_EXTENSIONS = [
  "pdf",
  "docx",
  "xlsx",
  "xls",
  "txt",
  "md",
  "markdown",
  "csv",
  "html",
  "htm",
] as const;

/** The reason a picked file cannot be uploaded, or null when it can. */
export function fileProblem(file: { name: string; size: number }): string | null {
  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (
    file.name.indexOf(".") === -1 ||
    !(ACCEPTED_EXTENSIONS as readonly string[]).includes(extension)
  ) {
    return `"${file.name}" is not a supported type. Upload a PDF, DOCX, XLSX, XLS, TXT, MD, CSV or HTML file.`;
  }
  if (file.size === 0) return `"${file.name}" is empty.`;
  if (file.size > LIMITS.maxFileBytes)
    return `"${file.name}" is too large. The limit is 25 MB per file.`;
  return null;
}
