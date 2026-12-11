import type { Source } from "@docchat/shared";

export const POLL_MS = 2000;

export const TYPE_LABEL: Record<Source["type"], string> = {
  upload: "Upload",
  url: "URL",
  crawl: "Crawl",
  gdrive: "Google Drive",
  notion: "Notion",
  s3: "S3",
};

export const STATUS_LABEL: Record<Source["status"], string> = {
  idle: "Idle",
  syncing: "Syncing",
  error: "Error",
};

export function documentsText(count: number): string {
  return `${count} ${count === 1 ? "document" : "documents"}`;
}
