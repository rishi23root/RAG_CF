// URL import connector (FR-61, FR-64). One page per configured URL; the URL is the external id.
import { z } from "zod";
import { checkUrl, safeFetch } from "./ssrf";
import { SourceError, type Connector, type FetchedItem } from "./types";

export interface UrlConfig {
  url: string;
}

export interface UrlConnectorDeps {
  fetch: typeof fetch;
  cleanHtml: (html: string) => Promise<{ html: string; title: string | null }>;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
}

const configSchema = z.object({ url: z.string().trim().min(1).max(2048) });

const PDF_MIME = "application/pdf";
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const HTML_MIME = "text/html";
const EXTENSIONS: Record<string, string> = {
  [PDF_MIME]: ".pdf",
  [DOCX_MIME]: ".docx",
  [HTML_MIME]: ".html",
};

const PDF_MAGIC = "%PDF-";
const ZIP_MAGIC = "PK\x03\x04";

/** Latin-1 view of the bytes, so ASCII markers can be searched without a copy per byte. */
function latin1(bytes: Uint8Array): string {
  return new TextDecoder("latin1").decode(bytes);
}

function sniffKind(bytes: Uint8Array, contentType: string): string {
  const head = latin1(bytes.subarray(0, 5));
  if (head === PDF_MAGIC) return PDF_MIME;
  if (head.startsWith(ZIP_MAGIC) && latin1(bytes).includes("word/document.xml")) return DOCX_MIME;
  if (contentType === HTML_MIME || contentType === "application/xhtml+xml") return HTML_MIME;
  const start = latin1(bytes.subarray(0, 256))
    .replace(/^\xEF\xBB\xBF/, "")
    .trimStart()
    .toLowerCase();
  if (start.startsWith("<!doctype html") || start.startsWith("<html")) return HTML_MIME;
  throw new SourceError("UNSUPPORTED_TYPE", "Only web pages, PDF and DOCX files can be imported.");
}

/** Keeps the filename to safe characters and at most 100 characters, with the extension. */
function makeFilename(rawSegment: string, hostname: string, mime: string): string {
  const ext = EXTENSIONS[mime] ?? "";
  const base = (rawSegment || hostname).replace(/[^A-Za-z0-9._-]/g, "-");
  const stem = base.endsWith(ext) ? base.slice(0, -ext.length) : base;
  return `${stem.slice(0, 100 - ext.length)}${ext}`;
}

export function urlConnector(deps: UrlConnectorDeps): Connector<UrlConfig> {
  return {
    type: "url",

    validateConfig(cfg: unknown): UrlConfig {
      const parsed = configSchema.safeParse(cfg);
      if (!parsed.success) throw new SourceError("URL_INVALID", "This is not a valid web address.");
      return { url: checkUrl(parsed.data.url).toString() };
    },

    async listItems(cfg: UrlConfig) {
      return { items: [{ externalId: cfg.url }] };
    },

    async fetchItem(cfg: UrlConfig, item): Promise<FetchedItem> {
      const res = await safeFetch(cfg.url, {
        fetch: deps.fetch,
        maxBytes: deps.maxBytes,
        timeoutMs: deps.timeoutMs,
        maxRedirects: deps.maxRedirects,
      });
      const { url, bytes } = res;
      const contentType =
        (res.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      const mime = sniffKind(bytes, contentType);

      const fallbackTitle = `${url.hostname}${url.pathname.replace(/\/$/, "")}`.slice(0, 200);
      const segments = url.pathname.split("/").filter((s) => s !== "");
      const rawSegment = segments[segments.length - 1] ?? "";
      const filename = makeFilename(rawSegment, url.hostname, mime);
      const etag = res.headers.get("ETag") ?? undefined;

      if (mime !== HTML_MIME) {
        return { bytes, mime, filename, externalId: item.externalId, title: fallbackTitle, etag };
      }
      const cleaned = await deps.cleanHtml(new TextDecoder("utf-8").decode(bytes));
      return {
        bytes: new TextEncoder().encode(cleaned.html),
        mime,
        filename,
        externalId: item.externalId,
        title: cleaned.title ?? fallbackTitle,
        etag,
      };
    },
  };
}
