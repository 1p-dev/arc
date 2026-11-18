import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../../runtime-api.js";

/**
 * The variable every routed harness reads the session's endpoint key from, named by its settings rather than written
 * into them: the same name the remote-seat recipes use (`codex-setup`, `kimi-setup`, ... "On another machine").
 */
export const ENDPOINT_KEY_ENV = "P1_SEAT_KEY";

/**
 * The folder of Arc's own that a harness routed through Arc's endpoint reads its settings from (and keeps its sessions
 * in, where its settings folder is also its data folder): `<state>/<harness>/arc-endpoint`. A harness's own home in the
 * gateway user's home is shared with its own login and with whatever the operator runs by hand, so a routed session
 * gets a folder of its own instead of a rewrite of that one. Inside the state dir, so it is durable on k8s and the
 * backup census carries it (`backup/census.ts`).
 */
export function harnessEndpointHome(harness: string, stateDir: string = resolveStateDir()): string {
  return path.join(stateDir, harness, "arc-endpoint");
}

/**
 * Write the files into the harness's folder, before each start, since what they name can change (the endpoint's port
 * is chosen when the gateway starts). No file holds a secret: the key is the session's, in the environment variable the
 * file names. Still each is 0600 in a 0700 folder, written atomically, and never through a link. Throws when one cannot
 * be written; answers the folder.
 */
export async function installEndpointHome(params: {
  harness: string;
  /** File name in the folder, and its content. */
  files: Readonly<Record<string, string>>;
  stateDir?: string;
}): Promise<string> {
  const home = harnessEndpointHome(params.harness, params.stateDir);
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  // The folder is Arc's own: a link put in its place is not followed.
  if ((await fs.lstat(home)).isSymbolicLink()) {
    throw new Error(`The ${params.harness} endpoint home ${home} is a link; Arc writes only into a folder of its own.`);
  }
  await fs.chmod(home, 0o700);
  for (const [name, content] of Object.entries(params.files)) {
    if (path.basename(name) !== name) {
      throw new Error(`An endpoint home file is named by itself, not by a path: ${name}`);
    }
    const target = path.join(home, name);
    // A fresh name, created exclusively, then renamed over the target: a reader never sees half a file, and a link
    // left at the target is replaced, not followed.
    const draft = path.join(home, `.${name}.${process.pid}.${randomUUID()}`);
    try {
      await fs.writeFile(draft, content, { mode: 0o600, flag: "wx" });
      await fs.rename(draft, target);
    } catch (error) {
      await fs.rm(draft, { force: true }).catch(() => undefined);
      throw error;
    }
  }
  return home;
}
