import { createAuthClient } from "better-auth/react";

// Same origin: the browser calls /api/auth/* on the page's own origin. Sessions live in the
// HttpOnly cookie set by the API; nothing is kept in web storage.
export const authClient = createAuthClient({ basePath: "/api/auth" });
