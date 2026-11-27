/**
 * What every POSIX place shares (`types.ts`): its paths, the folder its helpers run in when none is given, and the
 * Node they run with. `SidekickPosixPlace` is one; `posixHostOver` makes a bare one over a
 * transport alone, for a helper called with nothing more (its tests).
 */

import path from "node:path";
import type { AcpTransport } from "../transport.js";
import { REMOTE_ENDPOINT_FOLDER } from "./folders.js";
import { runOverTransport } from "./run.js";
import type { PlaceHelperHost, PlacePaths } from "./types.js";

/** Where a helper runs on a POSIX computer when its caller names no folder. */
export const POSIX_DEFAULT_CWD = "/";

/** The Node a POSIX computer runs Arc's scripts and bridge with: the one on the path of the account Sidekick runs as. */
export const POSIX_NODE = "node";

export const POSIX_PATHS: PlacePaths = {
  sep: path.posix.sep,
  join: (...parts) => path.posix.join(...parts),
  isAbsolute: (value) => path.posix.isAbsolute(value),
  // The folder is the answer of the helper that makes it (`remote-home.ts`): it is not known before.
  agentHome: () => undefined,
  endpointHome: (harness, root) => {
    if (root === undefined) {
      throw new Error(
        "A computer's settings homes are under its own folder of Arc's for harnesses, which was not given.",
      );
    }
    return path.posix.join(root, harness, REMOTE_ENDPOINT_FOLDER);
  },
};

/** A POSIX place over `transport` alone: its paths and its run, as `SidekickPosixPlace` has them. */
export function posixHostOver(transport: AcpTransport): PlaceHelperHost {
  return {
    paths: POSIX_PATHS,
    run: async (command, options) =>
      await runOverTransport({ transport, node: POSIX_NODE, defaultCwd: POSIX_DEFAULT_CWD, command, options }),
  };
}
