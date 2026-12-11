// SSRF checks and a size- and time-bounded fetch for URL imports (FR-64).
import { SourceError } from "./types";

export const URL_IMPORT_LIMITS = {
  maxBytes: 10 * 1024 * 1024,
  timeoutMs: 15_000,
  maxRedirects: 5,
} as const;

const BLOCKED_MESSAGE = "This address cannot be imported. Use a public http or https page.";

type Ipv4 = readonly [number, number, number, number];

/** Parses a dotted-decimal IPv4 address. Returns null for anything else. */
export function parseIpv4(host: string): Ipv4 | null {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return null;
  const nums = parts.map(Number);
  const [a, b, c, d] = nums;
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  if (nums.some((n) => n > 255)) return null;
  return [a, b, c, d];
}

/** Parses an IPv6 address (no brackets, dotted tail allowed) into eight 16-bit groups. */
export function expandIpv6(text: string): number[] | null {
  let s = text;
  const tail = /:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
  if (tail) {
    const v4 = parseIpv4(tail[1] ?? "");
    if (!v4) return null;
    const [a, b, c, d] = v4;
    s = `${s.slice(0, tail.index)}:${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const [headText = "", tailText = ""] = halves;
    const head = headText === "" ? [] : headText.split(":");
    const rest = tailText === "" ? [] : tailText.split(":");
    const missing = 8 - head.length - rest.length;
    if (missing < 1) return null;
    groups = [...head, ...Array<string>(missing).fill("0"), ...rest];
  } else {
    groups = s.split(":");
  }
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

// Ranges a public web import must never reach: loopback, private, link-local,
// shared (CGNAT), benchmark, multicast, reserved and broadcast.
const BLOCKED_IPV4: { base: Ipv4; bits: number }[] = [
  { base: [0, 0, 0, 0], bits: 8 },
  { base: [10, 0, 0, 0], bits: 8 },
  { base: [100, 64, 0, 0], bits: 10 },
  { base: [127, 0, 0, 0], bits: 8 },
  { base: [169, 254, 0, 0], bits: 16 },
  { base: [172, 16, 0, 0], bits: 12 },
  { base: [192, 0, 0, 0], bits: 24 },
  { base: [192, 168, 0, 0], bits: 16 },
  { base: [198, 18, 0, 0], bits: 15 },
  { base: [224, 0, 0, 0], bits: 4 },
  { base: [240, 0, 0, 0], bits: 4 },
];

function ipv4ToInt(ip: Ipv4): number {
  return ip.reduce((acc, octet) => acc * 256 + octet, 0);
}

function isBlockedIpv4(ip: Ipv4): boolean {
  const value = ipv4ToInt(ip);
  return BLOCKED_IPV4.some(({ base, bits }) => {
    const span = 2 ** (32 - bits);
    return Math.floor(value / span) === Math.floor(ipv4ToInt(base) / span);
  });
}

function v4FromWords(hi: number, lo: number): Ipv4 {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
}

function isBlockedIpv6(text: string): boolean {
  const g = expandIpv6(text);
  if (!g) return true; // fail closed on a literal we cannot read
  const w = (i: number): number => g[i] ?? 0;
  const first5Zero = [0, 1, 2, 3, 4].every((i) => w(i) === 0);
  const first6Zero = first5Zero && w(5) === 0;
  if (g.every((x) => x === 0)) return true; // ::
  if (first5Zero && w(5) === 0 && w(6) === 0 && w(7) === 1) return true; // ::1
  if ((w(0) & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((w(0) & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((w(0) & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((w(0) & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (first5Zero && w(5) === 0xffff) return isBlockedIpv4(v4FromWords(w(6), w(7))); // ::ffff:a.b.c.d
  if (first6Zero) return isBlockedIpv4(v4FromWords(w(6), w(7))); // ::a.b.c.d (compatible)
  // 64:ff9b::/96 (NAT64) with a private embedded IPv4
  const nat64 = w(0) === 0x64 && w(1) === 0xff9b && [2, 3, 4, 5].every((i) => w(i) === 0);
  if (nat64) return isBlockedIpv4(v4FromWords(w(6), w(7)));
  // 2002::/16 (6to4) with the IPv4 address in words 1 and 2
  if (w(0) === 0x2002) return isBlockedIpv4(v4FromWords(w(1), w(2)));
  return false;
}

/**
 * Parses a user-supplied URL and rejects anything that is not a public http(s)
 * address. Parse failures throw URL_INVALID; policy failures throw URL_BLOCKED.
 */
export function checkUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SourceError("URL_INVALID", "This is not a valid web address.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SourceError("URL_BLOCKED", BLOCKED_MESSAGE);
  }
  if (url.username !== "" || url.password !== "") {
    throw new SourceError("URL_BLOCKED", BLOCKED_MESSAGE);
  }
  if (url.port !== "" && url.port !== "80" && url.port !== "443") {
    throw new SourceError("URL_BLOCKED", BLOCKED_MESSAGE);
  }
  const host = url.hostname.toLowerCase();
  if (host.startsWith("[")) {
    if (isBlockedIpv6(host.slice(1, -1))) throw new SourceError("URL_BLOCKED", BLOCKED_MESSAGE);
    return url;
  }
  const name = host.replace(/\.$/, "");
  const blockedName =
    name === "localhost" ||
    name.endsWith(".localhost") ||
    name.endsWith(".internal") ||
    name.endsWith(".local");
  if (blockedName) throw new SourceError("URL_BLOCKED", BLOCKED_MESSAGE);
  const v4 = parseIpv4(name);
  if (v4) {
    if (isBlockedIpv4(v4)) throw new SourceError("URL_BLOCKED", BLOCKED_MESSAGE);
    return url;
  }
  // A single-label name is an internal host, not a public one.
  if (!name.includes(".")) throw new SourceError("URL_BLOCKED", BLOCKED_MESSAGE);
  return url;
}

export interface SafeFetchOptions {
  fetch: typeof fetch;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
}

export interface SafeFetchResult {
  url: URL;
  status: number;
  headers: Headers;
  bytes: Uint8Array;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const USER_AGENT = "DocChatBot/1.0";
const ACCEPT =
  "text/html,application/xhtml+xml,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document;q=0.9,*/*;q=0.1";

/** Rejects with the abort reason as soon as signal fires, even if work never settles. */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function discard(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined);
}

async function requestOnce(
  doFetch: typeof fetch,
  url: URL,
  signal: AbortSignal,
): Promise<Response> {
  try {
    return await raceAbort(
      doFetch(url.toString(), {
        redirect: "manual",
        signal,
        headers: { "User-Agent": USER_AGENT, Accept: ACCEPT },
      }),
      signal,
    );
  } catch {
    throw new SourceError("FETCH_FAILED", "The site could not be reached.");
  }
}

async function readBody(res: Response, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
  const declared = res.headers.get("Content-Length");
  if (declared !== null && Number(declared) > maxBytes) {
    await discard(res);
    throw new SourceError("TOO_LARGE", "The page is larger than 10 MB.");
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const result = await raceAbort(reader.read(), signal);
      if (result.done) break;
      total += result.value.byteLength;
      if (total > maxBytes) throw new SourceError("TOO_LARGE", "The page is larger than 10 MB.");
      chunks.push(result.value);
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * GET a public URL with redirects re-validated on every hop, a size cap and one
 * timeout for the whole operation (all hops and the body read).
 */
export async function safeFetch(rawUrl: string, opts: SafeFetchOptions): Promise<SafeFetchResult> {
  const maxBytes = opts.maxBytes ?? URL_IMPORT_LIMITS.maxBytes;
  const timeoutMs = opts.timeoutMs ?? URL_IMPORT_LIMITS.timeoutMs;
  const maxRedirects = opts.maxRedirects ?? URL_IMPORT_LIMITS.maxRedirects;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const { signal } = controller;
  try {
    let url = checkUrl(rawUrl);
    let redirects = 0;
    for (;;) {
      const res = await requestOnce(opts.fetch, url, signal);
      const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get("Location") : null;
      if (location !== null) {
        await discard(res);
        redirects += 1;
        if (redirects > maxRedirects) {
          throw new SourceError("TOO_MANY_REDIRECTS", "The page redirected more than 5 times.");
        }
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          throw new SourceError("URL_INVALID", "This is not a valid web address.");
        }
        url = checkUrl(next.toString());
        continue;
      }
      if (res.status < 200 || res.status > 299) {
        await discard(res);
        throw new SourceError("FETCH_FAILED", `The site returned an error (HTTP ${res.status}).`);
      }
      const bytes = await readBody(res, maxBytes, signal);
      return { url, status: res.status, headers: res.headers, bytes };
    }
  } catch (err) {
    if (signal.aborted)
      throw new SourceError("TIMEOUT", "The site did not answer within 15 seconds.");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
