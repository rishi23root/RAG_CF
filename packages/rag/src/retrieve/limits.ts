export const RETRIEVAL_LIMITS = {
  vectorTopK: 40, // topK when the version_id $in filter is used
  vectorTopKWide: 100, // topK with namespace only (ids only)
  maxFilterVersions: 60, // above this many active versions, no $in filter
  ftsLimit: 40,
  rrfK: 60,
  fusedKeep: 24,
  perDocumentCap: 6,
  contextTokens: 6000, // neighbour expansion budget
  maxQueryTerms: 32,
} as const;
