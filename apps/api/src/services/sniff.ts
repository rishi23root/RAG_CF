// The stored type comes from the bytes (FR-11). The client Content-Type is never read.
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const OLE2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const DECODE_CHUNK = 64 * 1024;

/** Entry names from the zip central directory, or null when the zip is malformed. */
function zipEntryNames(bytes: Buffer): Set<string> | null {
  // The end record is 22 bytes plus a comment of at most 65,535.
  const lowest = Math.max(0, bytes.length - 22 - 0xffff);
  for (let end = bytes.length - 22; end >= lowest; end--) {
    if (bytes.readUInt32LE(end) !== 0x06054b50) continue;
    const count = bytes.readUInt16LE(end + 10);
    let at = bytes.readUInt32LE(end + 16);
    const names = new Set<string>();
    for (let i = 0; i < count; i++) {
      if (at + 46 > end || bytes.readUInt32LE(at) !== 0x02014b50) return null;
      const nameEnd = at + 46 + bytes.readUInt16LE(at + 28);
      if (nameEnd > end) return null;
      names.add(bytes.toString("utf8", at + 46, nameEnd));
      at = nameEnd + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    }
    return names;
  }
  return null;
}

/** True when an OLE2 directory entry is the Excel workbook stream. */
function hasWorkbookStream(bytes: Buffer): boolean {
  for (let at = 0; at + 128 <= bytes.length; at += 128) {
    if (bytes[at + 66] !== 2) continue; // 2 = stream object
    const nameLength = bytes.readUInt16LE(at + 64);
    for (const name of ["Workbook", "Book"]) {
      if (nameLength === (name.length + 1) * 2 && bytes.toString("utf16le", at, at + name.length * 2) === name) {
        return true;
      }
    }
  }
  return false;
}

function isText(bytes: Buffer): boolean {
  for (const byte of bytes) {
    if (byte === 0x7f || (byte < 0x20 && byte !== 9 && byte !== 10 && byte !== 12 && byte !== 13)) return false;
  }
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  try {
    // In chunks, so a large file never becomes one large string.
    for (let at = 0; at < bytes.length; at += DECODE_CHUNK) {
      decoder.decode(bytes.subarray(at, at + DECODE_CHUNK), { stream: true });
    }
    decoder.decode();
    return true;
  } catch {
    return false;
  }
}

function startsAsHtml(bytes: Buffer): boolean {
  let at = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (at < bytes.length && [9, 10, 12, 13, 32].includes(bytes[at]!)) at++;
  const head = bytes.toString("latin1", at, at + 14).toLowerCase();
  return head === "<!doctype html" || head.startsWith("<html");
}

/** The mime type to store, or null when the file is not an accepted type. */
export function sniffMime(bytes: Buffer, filename: string): string | null {
  if (bytes.toString("latin1", 0, 5) === "%PDF-") return "application/pdf";
  if (bytes.toString("latin1", 0, 4) === "PK\x03\x04") {
    const names = zipEntryNames(bytes);
    if (!names?.has("[Content_Types].xml")) return null;
    if (names.has("word/document.xml")) return DOCX;
    return names.has("xl/workbook.xml") ? XLSX : null;
  }
  if (bytes.subarray(0, 8).equals(OLE2)) return hasWorkbookStream(bytes) ? "application/vnd.ms-excel" : null;
  if (!isText(bytes)) return null;
  const name = filename.toLowerCase();
  if (startsAsHtml(bytes) || name.endsWith(".html") || name.endsWith(".htm")) return "text/html";
  if (name.endsWith(".csv")) return "text/csv";
  return name.endsWith(".md") || name.endsWith(".markdown") ? "text/markdown" : "text/plain";
}
