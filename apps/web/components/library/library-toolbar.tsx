"use client";

import { DOCUMENT_STATUS_FILTERS, type ListDocumentsQuery } from "@docchat/shared";
import { Input } from "@/components/ui/input";

type Status = NonNullable<ListDocumentsQuery["status"]>;
type Source = (typeof SOURCES)[number];
type Sort = (typeof SORTS)[number];

/** What the library asks the server for. Unset means the default: no filter, and the "last updated" order. */
export interface DocumentFilters {
  q?: string;
  status?: Status;
  source?: Source;
  sort?: Sort;
}

const STATUS_LABEL: Record<Status, string> = {
  ready: "Ready",
  processing: "Processing",
  failed: "Failed",
};
// The URL and crawl sources are the ones this library offers; the API accepts the others too.
const SOURCES = ["upload", "url", "crawl"] as const;
const SOURCE_NAME: Record<Source, string> = { upload: "Upload", url: "URL", crawl: "Crawl" };
// "Last updated" is the default, which is no sort parameter at all.
const SORTS = ["name", "size"] as const;
const SORT_NAME: Record<Sort, string> = { name: "Name", size: "Size" };

/** The option's value when it is one of the allowed values, otherwise undefined ("All" or the default). */
function choose<T extends string>(options: readonly T[], value: string): T | undefined {
  return options.find((option) => option === value);
}

export interface ToolbarProps {
  search: string;
  onSearch: (text: string) => void;
  status: Status | undefined;
  source: Source | undefined;
  sort: Sort | undefined;
  onChange: (change: Partial<DocumentFilters>) => void;
}

const FIELD = "flex min-w-0 flex-col gap-1 text-sm font-medium";
const SELECT =
  "h-9 rounded-md border border-input bg-transparent px-3 text-sm font-normal shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50";

export function LibraryToolbar({ search, onSearch, status, source, sort, onChange }: ToolbarProps) {
  return (
    <div role="search" aria-label="Find documents" className="flex flex-wrap items-end gap-3">
      <label className={`${FIELD} w-full sm:w-72`}>
        Search by title
        <Input
          type="search"
          maxLength={200}
          value={search}
          onChange={(event) => onSearch(event.target.value)}
          className="font-normal"
        />
      </label>
      <label className={`${FIELD} w-full sm:w-44`}>
        Status
        <select
          className={SELECT}
          value={status ?? ""}
          onChange={(event) =>
            onChange({ status: choose(DOCUMENT_STATUS_FILTERS, event.target.value) })
          }
        >
          <option value="">All statuses</option>
          {DOCUMENT_STATUS_FILTERS.map((value) => (
            <option key={value} value={value}>
              {STATUS_LABEL[value]}
            </option>
          ))}
        </select>
      </label>
      <label className={`${FIELD} w-full sm:w-44`}>
        Source
        <select
          className={SELECT}
          value={source ?? ""}
          onChange={(event) => onChange({ source: choose(SOURCES, event.target.value) })}
        >
          <option value="">All sources</option>
          {SOURCES.map((value) => (
            <option key={value} value={value}>
              {SOURCE_NAME[value]}
            </option>
          ))}
        </select>
      </label>
      <label className={`${FIELD} w-full sm:w-44`}>
        Sort by
        <select
          className={SELECT}
          value={sort ?? ""}
          onChange={(event) => onChange({ sort: choose(SORTS, event.target.value) })}
        >
          <option value="">Last updated</option>
          {SORTS.map((value) => (
            <option key={value} value={value}>
              {SORT_NAME[value]}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
