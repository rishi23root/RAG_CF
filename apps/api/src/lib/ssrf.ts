// SSRF-safe fetch for URL imports (FR-64). The checks live in @docchat/connectors; this binds the runtime fetch.
import { cleanHtml, safeFetch, urlConnector, type SafeFetchOptions } from "@docchat/connectors";

let override: typeof fetch | null = null;

/** Tests only: replaces the outbound fetch. Pass null to restore. */
export function setImportFetchForTests(f: typeof fetch | null): void {
  override = f;
}

export function importFetch(): typeof fetch {
  return override ?? ((input, init) => fetch(input, init));
}

export function fetchPublicUrl(url: string, opts: Omit<SafeFetchOptions, "fetch"> = {}) {
  return safeFetch(url, { ...opts, fetch: importFetch() });
}

export function createUrlConnector() {
  return urlConnector({ fetch: importFetch(), cleanHtml });
}
