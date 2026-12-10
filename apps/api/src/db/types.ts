export interface Ctx {
  userId: string;
  workspaceId: string;
}

export type SqlValue = string | number | null;

export interface WorkspaceRow {
  id: string;
  owner_user_id: string;
  name: string;
  plan: string;
  created_at: number;
}

export interface SourceRow {
  id: string;
  workspace_id: string;
  type: "upload" | "url" | "crawl" | "gdrive" | "notion" | "s3";
  name: string;
  config_json: string;
  status: "idle" | "syncing" | "error";
  auto_sync: number;
  last_synced_at: number | null;
  last_error: string | null;
  created_at: number;
}

export interface DocumentRow {
  id: string;
  workspace_id: string;
  source_id: string;
  external_id: string | null;
  title: string;
  mime: string;
  active_version_id: string | null;
  latest_version_no: number;
  state: "active" | "deleting";
  created_at: number;
  updated_at: number;
}

export interface VersionRow {
  id: string;
  workspace_id: string;
  document_id: string;
  version_no: number;
  filename: string;
  r2_key: string | null;
  sha256: string;
  size_bytes: number;
  page_count: number | null;
  status:
    | "queued"
    | "parsing"
    | "chunking"
    | "embedding"
    | "indexing"
    | "activating"
    | "ready"
    | "failed"
    | "superseded"
    | "purged";
  progress: number;
  pages_done: number;
  error_code: string | null;
  warnings_json: string | null;
  parser: string | null;
  parser_version: string | null;
  embed_model: string | null;
  chunk_count: number | null;
  table_count: number | null;
  ocr_pages: number | null;
  workflow_instance_id: string | null;
  vector_mutation_id: string | null;
  created_at: number;
  activated_at: number | null;
  superseded_at: number | null;
}

export interface ChunkRow {
  rowid: number;
  id: string;
  workspace_id: string;
  document_id: string;
  version_id: string;
  ordinal: number;
  kind: "text" | "table" | "ocr";
  page_start: number | null;
  page_end: number | null;
  heading_path: string | null;
  text: string;
  context_prefix: string | null;
  token_count: number;
}

export interface InsightRow {
  version_id: string;
  workspace_id: string;
  document_id: string;
  status: "pending" | "ready" | "failed";
  summary: string | null;
  outline_json: string | null;
  key_facts_json: string | null;
  questions_json: string | null;
  created_at: number;
}

export interface ConversationRow {
  id: string;
  workspace_id: string;
  user_id: string;
  title: string;
  scope_json: string;
  created_at: number;
  updated_at: number;
}

export interface MessageRow {
  id: string;
  workspace_id: string;
  conversation_id: string;
  role: "user" | "assistant";
  content: string;
  status: "answered" | "partial" | "refused" | "error" | "redacted";
  citations_json: string | null;
  cited_document_ids: string | null;
  rewritten_query: string | null;
  top_score: number | null;
  model: string | null;
  latency_ms: number | null;
  feedback: number | null;
  created_at: number;
}

export interface ReceiptRow {
  id: string;
  workspace_id: string;
  target_type: "document" | "source" | "account";
  target_id: string;
  status: "running" | "verified" | "failed";
  counts_json: string | null;
  started_at: number;
  verified_at: number | null;
}
