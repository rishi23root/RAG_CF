// `pnpm deploy`: build, apply remote migrations, deploy. Run `pnpm provision` first.
import { z } from "zod";
import { missingCredentials, type Env } from "./infra/credentials";
import { isEntryPoint, run, wrangler, type Runner } from "./infra/run";

const DATABASE = "docchat";
const databaseList = z.array(z.object({ name: z.string() }));

type Deps = { env: Env; run: Runner; log: (message: string) => void };

/** Returns the process exit code. */
export async function deploy({ env, run, log }: Deps): Promise<number> {
  const missing = missingCredentials(env);
  if (missing.length > 0) {
    log(`Missing environment variable(s): ${missing.join(", ")}`);
    return 1;
  }
  const inherit = { inherit: true };
  const migrate = () => wrangler(run, ["d1", "migrations", "apply", "DB", "--remote"], inherit);
  const publish = () => wrangler(run, ["deploy"], inherit);
  try {
    await run("pnpm", ["build"], inherit);
    const databases = databaseList.parse(JSON.parse(await wrangler(run, ["d1", "list", "--json"])));
    // On the first run the database does not exist until the deploy auto-provisions it.
    const exists = databases.some((database) => database.name === DATABASE);
    for (const step of exists ? [migrate, publish] : [publish, migrate]) await step();
    return 0;
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await deploy({
    env: process.env,
    run,
    log: (message) => console.log(message),
  });
}
