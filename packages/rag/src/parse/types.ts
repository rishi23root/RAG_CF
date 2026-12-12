/** One run of text as pdf.js reports it. PDF points, origin bottom-left; `y` is the baseline. */
export interface TextItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  bold: boolean;
}

/** A page before layout: its size, whether it is a scan, and its text items in pdf.js order. */
export interface RawPage {
  page: number;
  width: number;
  height: number;
  scanned: boolean;
  /** Set when the page's images are too large to decode; only its text was read. */
  imagesSkipped?: boolean;
  items: TextItem[];
}

/** Box in PDF points, origin bottom-left, on the block's first page. */
export interface BBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type Block =
  | { type: "heading"; text: string; level: number; bbox: BBox }
  | { type: "para"; text: string; bbox: BBox }
  /** Reserved by the spec; the layout builder does not emit lists yet. */
  | { type: "list"; text: string; bbox: BBox }
  /** `rows[0]` is the header row. A table joined across pages spans `page_start..page_end`. */
  | {
      type: "table";
      rows: string[][];
      caption: string;
      page_start: number;
      page_end: number;
      bbox: BBox;
    };

export interface ParsedPage {
  page: number;
  markdown: string;
  blocks: Block[];
  scanned: boolean;
  /** Set by `parseDocument` when a PDF page's content could not be read. */
  empty?: boolean;
}
