import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CREDENTIAL_VARS } from "./credentials";

export type Runner = (
  command: string,
  args: string[],
  options?: { input?: string; inherit?: boolean },
) => Promise<string>;

/** Runs a command without a shell and returns its stdout ("" when `inherit` is set). */
export const run: Runner = (command, args, { input, inherit = false } = {}) =>
  new Promise((resolve, reject) => {
    const output = inherit ? "inherit" : "pipe";
    const stdin = input !== undefined ? "pipe" : inherit ? "inherit" : "ignore";
    const child = spawn(command, args, { stdio: [stdin, output, output] });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) return resolve(stdout);
      // The child may echo its stdin, which can be a secret, or a credential value
      // (wrangler errors quote the API path, which holds the account id).
      let captured = stderr + stdout;
      for (const value of [input, ...CREDENTIAL_VARS.map((name) => process.env[name])]) {
        if (value) captured = captured.replaceAll(value, "[redacted]");
      }
      reject(
        new Error(`Command failed (exit ${code}): ${[command, ...args].join(" ")}\n${captured}`),
      );
    });
    // A child that exits before reading stdin is reported through its exit code.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });

export function wrangler(
  runner: Runner,
  args: string[],
  options?: Parameters<Runner>[2],
): Promise<string> {
  return runner("pnpm", ["exec", "wrangler", ...args, "-c", "wrangler.jsonc"], options);
}

/** True when the module at `moduleUrl` is the script Node was started with. */
export function isEntryPoint(moduleUrl: string): boolean {
  const entry = process.argv[1];
  return entry !== undefined && realpathSync(entry) === fileURLToPath(moduleUrl);
}
