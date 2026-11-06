import { createAgentProtectedPathPolicy } from "../infra/agent-protected-path.js";
import { readOpenedAsync } from "../knowledge/memory-space-bounded-read.js";
import { assertLocalMediaAllowed } from "./local-media-access.js";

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
 */
export async function readLocalMediaWithinRoots(params: {
  filePath: string;
  localRoots: readonly string[];
  maxBytes: number;
}): Promise<Buffer> {
  const opened = await createAgentProtectedPathPolicy({ capabilityRoots: params.localRoots }).openFile({
    path: params.filePath,
    operation: "source",
    maxBytes: params.maxBytes,
  });
  let handedOn = false;
  try {
    await assertLocalMediaAllowed(opened.realPath, params.localRoots);
    handedOn = true;
    // Closes the handle whatever happens.
    return await readOpenedAsync(
      { handle: opened.handle, stats: opened.stat },
      `Local media file is larger than ${params.maxBytes} bytes, or could not be read`,
      params.maxBytes,
    );
  } finally {
    if (!handedOn) {
      await opened.handle.close().catch(() => {});
    }
  }
}
