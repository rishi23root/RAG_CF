// The built-in upload source. Files arrive through POST /api/documents, so there is nothing to list or fetch.
import type { Connector } from "./types";

export const uploadConnector: Connector<Record<string, never>> = {
  type: "upload",
  validateConfig: () => ({}),
  listItems: async () => ({ items: [] }),
  fetchItem: async () => {
    throw new Error("Uploads arrive through POST /api/documents, not a fetch.");
  },
};
