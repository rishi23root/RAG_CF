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

/** The longest address in characters, counted after normalisation: encoding can make a typed address longer. */
const MAX_URL_CHARS = 2048;

const configSchema = z.object({ url: z.string().trim().min(1).max(MAX_URL_CHARS) });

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

/** Byte-to-character view of the bytes (Latin-1 reading), so ASCII markers can be searched. */
function latin1(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += String.fromCharCode(byte);
  return out;
}

const META_CHARSET = /<meta[^>]*?charset\s*=\s*["']?\s*([A-Za-z0-9._:-]+)/i;
const HEADER_CHARSET = /;\s*charset\s*=\s*([^;]+)/i;

/** The charset parameter of a Content-Type header, lowercased, or null. */
function charsetFromHeader(contentType: string | null): string | null {
  const label = HEADER_CHARSET.exec(contentType ?? "")?.[1];
  const cleaned = label?.trim().replace(/^["']|["']$/g, "").toLowerCase() ?? "";
  return cleaned === "" ? null : cleaned;
}

/** The charset named by a meta tag in the first 1024 bytes, lowercased, or null. */
function charsetFromMeta(bytes: Uint8Array): string | null {
  const label = META_CHARSET.exec(latin1(bytes.subarray(0, 1024)))?.[1];
  return label?.toLowerCase() ?? null;
}

/** Decodes HTML with the label, or as UTF-8 when the label is absent or unknown to the runtime. */
function decodeHtml(bytes: Uint8Array, label: string | null): string {
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(label ?? "utf-8");
  } catch {
    decoder = new TextDecoder("utf-8");
  }
  return decoder.decode(bytes);
}

const SPACE_ENTITY = /&(?:nbsp|ensp|emsp|thinsp|#160|#x0*a0|#32|#x0*20);/gi;

/** The text a reader sees in cleaned HTML: head removed, tags and space entities read as spaces. */
function visibleText(html: string): string {
  return html
    .replace(/<head\b[\s\S]*?<\/head>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(SPACE_ENTITY, " ")
    .replace(/\s+/g, " ")
    .trim();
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
      const normalized = checkUrl(parsed.data.url).toString();
      if (normalized.length > MAX_URL_CHARS) {
        throw new SourceError(
          "URL_INVALID",
          `This web address is too long. The limit is ${MAX_URL_CHARS} characters after special characters are encoded.`,
        );
      }
      return { url: normalized };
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
      const label = charsetFromHeader(res.headers.get("Content-Type")) ?? charsetFromMeta(bytes);
      const cleaned = await deps.cleanHtml(decodeHtml(bytes, label));
      if (visibleText(cleaned.html) === "") {
        throw new SourceError("NO_TEXT", "The page has no readable text.");
      }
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
