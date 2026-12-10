// Fails fast, before a remote command, when the Cloudflare credentials are not in the environment.
import { missingCredentials } from "./infra/credentials";

const missing = missingCredentials(process.env);
if (missing.length > 0) {
  console.error(`Missing environment variable(s): ${missing.join(", ")}`);
  process.exit(1);
}
