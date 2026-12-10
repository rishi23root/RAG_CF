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
