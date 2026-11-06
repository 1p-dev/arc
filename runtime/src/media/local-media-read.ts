import { createAgentProtectedPathPolicy } from "../infra/agent-protected-path.js";
import { readOpenedAsync } from "../knowledge/memory-space-bounded-read.js";
import { assertLocalMediaAllowed, getDefaultLocalRoots } from "./local-media-access.js";

/**
 * Read a local file named on an agent's behalf, from inside the roots it may
 * read (#92).
 *
 * The roots alone were the whole check, and a root is a folder the agent can
 * write: a hard link it makes there to the live config sits inside the root by
 * every path test while its bytes are the config's. Widening a session's roots
 * to its project's workspace widened that with them. So the read meets the
 * agent file policy, the one every file tool already meets: the gateway's
 * protected stores (the config, the environment files, the auth, device and
 * node stores) and hard-linked files are refused wherever they sit. The open
 * does not follow a link swapped in after the caller's root check, and that
 * check is repeated on the file actually opened.
 *
 * `maxBytes` bounds what is read at all, on the bytes read and not only the
 * size at open (#92 review: a file the agent grew between the open and the read
 * was read whole), so neither a sparse nor a growing file can hold the gateway
 * reading gigabytes.
 *
 * `localRoots` undefined is the default roots, with their own rules
 * (`assertLocalMediaAllowed`); an empty list allows nothing. Every local read
 * `loadWebMedia` makes without a reader of its own comes here, roots or not
 * (#92 review: a read with no roots took the plain reader, and sent a hard link
 * to the config from a default root).
 */
export async function readLocalMediaWithinRoots(params: {
  filePath: string;
  localRoots: readonly string[] | undefined;
  maxBytes: number;
}): Promise<Buffer> {
  const capabilityRoots = params.localRoots ?? getDefaultLocalRoots();
  const opened = await createAgentProtectedPathPolicy({ capabilityRoots }).openFile({
    path: params.filePath,
    operation: "source",
  });
  let handedOn = false;
  try {
    await assertLocalMediaAllowed(opened.realPath, params.localRoots);
    handedOn = true;
    // Refuses from the size at open first, then one byte past the limit if the
    // file grew; closes the handle whatever happens. The message is the media
    // loader's own ("Media exceeds"), since every local read it makes is this one.
    return await readOpenedAsync(
      { handle: opened.handle, stats: opened.stat },
      `Media exceeds the ${params.maxBytes}-byte read limit, or could not be read`,
      params.maxBytes,
    );
  } finally {
    if (!handedOn) {
      await opened.handle.close().catch(() => {});
    }
  }
}
