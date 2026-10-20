import { isAgentWriteOnlyWorkspaceFile } from "../../canon/agent-write-only-workspace-files.js";
import type { SandboxFsBridge } from "./fs-bridge.js";
import { hidePathsFromFsBridge } from "./hidden-paths-bridge.js";

/**
 * The jail's write-only files, made write-only at the floor.
 *
 * ONE PLACE, because every file a jailed agent can reach comes through the fs
 * bridge and nothing else. `read` and `sandbox_search` are built on it
 * (`pi-tools.read.ts`, `pi-tools.search.ts`), `summarise_file` reads its ranges,
 * the media and pdf paths read through `createSandboxBridgeReadFile`, and
 * `apply_patch`, `write` and `edit` mutate through it. A jailed agent has no
 * shell -- `exec` is outside `JAIL_FLOOR` -- so a path rule here is enforceable
 * rather than advisory, which is the whole reason this can be done at all.
 *
 * WHICH BRIDGE. Both of them: `resolveSandboxContext` is the single site where
 * a sandbox's bridge is constructed, local (docker mirror) or remote (loopback
 * SSH), so wrapping there covers backends nobody has written yet as well.
 *
 * THE REFUSAL IS THE BORING ONE. The file answers exactly as a missing file
 * does -- `stat` is `null`, a read throws ENOENT, the listing does not carry it
 * -- because the alternative tells the agent there is something there it is not
 * allowed to see, and a customer-facing agent repeating that is a worse leak
 * than the line it would have read. `read`'s own `access` op already turns a
 * null stat into `ENOENT`, so the tool's answer is the one it gives for a name
 * that was never written.
 *
 * WRITES THROUGH THE BRIDGE ARE REFUSED TOO. Nothing legitimate writes this
 * way: `suggestion_record` stores rows in `1p.db` since 2026-10-20 and never
 * touched a bridge before that. Leaving the write path open would let an agent
 * that reached a write tool plant a file of its own words under the name its
 * owner's older build reads, which is the same defect wearing the other coat.
 * The guard stays for as long as a left-over copy can be in a workspace.
 *
 * WHAT THIS DOES NOT COVER, stated rather than implied. A symlink inside the
 * workspace pointing at the notebook under another name would be followed: both
 * bridges canonicalise after this guard has run, and the guard sees only the
 * path the caller named. A jailed agent cannot create one -- no shell, and no
 * symlink-creating tool on the floor -- so the only author would be the owner,
 * on their own workspace, deliberately. Listings are unaffected either way:
 * both bridges exclude symlinks from the walk.
 */
export function hideWriteOnlyWorkspaceFiles(bridge: SandboxFsBridge): SandboxFsBridge {
  return hidePathsFromFsBridge(
    bridge,
    (resolved) =>
      isAgentWriteOnlyWorkspaceFile(resolved.containerPath) ||
      isAgentWriteOnlyWorkspaceFile(resolved.hostPath) ||
      isAgentWriteOnlyWorkspaceFile(resolved.relativePath),
  );
}
