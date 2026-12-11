// Connector contract (SRS FR-61) and the error type every source failure uses.

export interface ExternalItem {
  externalId: string;
  name?: string;
}

export interface FetchedItem {
  bytes: Uint8Array;
  mime: string;
  filename: string;
  externalId: string;
  title: string;
  etag?: string;
  updatedAt?: number;
}

export interface Connector<Cfg> {
  type: string;
  validateConfig(cfg: unknown): Cfg;
  listItems(cfg: Cfg, cursor?: string): Promise<{ items: ExternalItem[]; next?: string }>;
  fetchItem(cfg: Cfg, item: ExternalItem): Promise<FetchedItem>;
}

export type SourceErrorCode =
  | "URL_BLOCKED"
  | "URL_INVALID"
  | "TOO_LARGE"
  | "TIMEOUT"
  | "TOO_MANY_REDIRECTS"
  | "FETCH_FAILED"
  | "UNSUPPORTED_TYPE"
  | "NO_TEXT";

/** Message is safe to show a user. It never contains the requested URL or host. */
export class SourceError extends Error {
  constructor(
    readonly code: SourceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SourceError";
  }
}
