export const CREDENTIAL_VARS = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"] as const;

export type Env = Record<string, string | undefined>;

/** Names (never values) of the credential variables that are unset or empty. */
export function missingCredentials(env: Env): string[] {
  return CREDENTIAL_VARS.filter((name) => !env[name]);
}
