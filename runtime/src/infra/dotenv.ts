import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { resolvePlayerOneStateDir } from "../canon/paths.js";

/**
 * Loads the state dir's `.env` (`$PLAYER_ONE_STATE_DIR/.env`, else
 * `~/.1p/.env`) into `process.env` without overriding a name that is already
 * set. The CLI calls it once at start (`cli/run-main.ts`, the gateway
 * included), and every config read of the real process env calls it again
 * (`config/io.ts`), so a value the file holds comes back after something
 * deleted it.
 *
 * A `.env` in the working directory is never read. That file belongs to
 * whatever directory the process started in: `/app` in the container, which
 * the gateway's own user owns, the service user's home on a host, a project
 * folder an agent works in. An agent can write all of those, and every config
 * read used to copy the file into the gateway's `process.env` unfiltered, the
 * proxy and TLS switches the config env block refuses included (#14 security
 * review). The state dir's file is a protected path
 * (`infra/agent-protected-path.ts`), so only the host writes it.
 */
export function loadDotEnv(opts?: { quiet?: boolean }): void {
  const quiet = opts?.quiet ?? true;
  const stateDirEnvPath = path.join(resolvePlayerOneStateDir(process.env), ".env");
  if (!fs.existsSync(stateDirEnvPath)) {
    return;
  }
  dotenv.config({ quiet, path: stateDirEnvPath, override: false });
}
