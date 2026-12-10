import type { D1Migration } from "cloudflare:test";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      /** fixtures/pdfs/text-report.pdf, base64. */
      TEST_REPORT_PDF: string;
    }
  }
}
