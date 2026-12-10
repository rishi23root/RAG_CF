export type PdfParseErrorCode = "ENCRYPTED_PDF" | "TOO_MANY_PAGES";

/** A PDF that cannot be parsed for a reason the user can act on. Messages carry no document content. */
export class PdfParseError extends Error {
  readonly code: PdfParseErrorCode;

  constructor(code: PdfParseErrorCode, message: string) {
    super(message);
    this.name = "PdfParseError";
    this.code = code;
  }
}
