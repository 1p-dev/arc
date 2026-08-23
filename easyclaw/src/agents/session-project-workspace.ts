/**
 * Where a session's own work belongs on disk.
 *
 * A session that belongs to a project writes into that project's default
 * workspace, not into the agent's own main workspace. The agent tools that
 * already honour this (`workspace_write_file`, the assistant-image hooks) get
 * there through the plugin's `resolveSessionProjectWorkspaceSync`, but `exec`
 * could not: the `workspaces` table is owned by the plugin, so the gateway has
 * no way to look a workspace path up for itself. `exec` therefore defaulted to
 * the agent's main workspace and a file written by a project session silently
 * left its project (#615).
 *
 * The plugin injects the one resolver here at boot, importing this module over
 * `openclaw/plugin-sdk`, which the plugin bundle keeps external
 * (plugin/scripts/build.mjs) so both halves share this module instance rather
 * than each holding a copy. Nothing else changes: with no resolver registered
 * -- a gateway running without the plugin, or any test that does not install
 * one -- every caller keeps its existing behaviour.
 *
 * Plain module state is deliberate here despite
 * [[openclaw-plugin-double-evaluation]]: the plugin default export is evaluated
 * twice per boot, so this setter is called twice, but both evaluations register
 * the same data-only reader. There is no good-candidate/unusable-candidate race
 * of the kind that forced the `globalThis` candidate list for captured runtime
 * handles, so the last write is always as good as the first.
 */
export type SessionProjectWorkspace = {
  workspaceDir: string;
  workspaceId: string;
  workspaceName: string;
};

type SessionProjectWorkspaceResolver = (sessionKey: string) => SessionProjectWorkspace | null;

/** A workspace named by the directory it lives at, for describing where a write went. */
export type WorkspaceIdentity = { workspaceId: string; workspaceName: string };

type WorkspaceByPathResolver = (dir: string) => WorkspaceIdentity | null;

let resolver: SessionProjectWorkspaceResolver | null = null;
let byPathResolver: WorkspaceByPathResolver | null = null;

/** Install the plugin's resolver. Passing `null` restores the unresolved default. */
export function setSessionProjectWorkspaceResolver(
  next: SessionProjectWorkspaceResolver | null,
): void {
  resolver = next;
}

/**
 * The session's project workspace, or `null` when there isn't one -- no
 * session key, no resolver installed, no project, or the default project. A
 * throwing resolver is treated as "no project workspace" rather than failing
 * the tool call that asked: this only ever selects a default, and the caller's
 * previous default is always still available behind it.
 */
export function resolveSessionProjectWorkspace(
  sessionKey: string | undefined,
): SessionProjectWorkspace | null {
  if (!sessionKey || !resolver) return null;
  try {
    return resolver(sessionKey);
  } catch {
    return null;
  }
}

/** Install the plugin's path lookup. Passing `null` restores the unresolved default. */
export function setWorkspaceByPathResolver(next: WorkspaceByPathResolver | null): void {
  byPathResolver = next;
}

/**
 * The workspace a directory belongs to, or `null` when nothing knows.
 *
 * Needed to say where a write actually went. Naming only the workspace the file
 * SHOULD have gone to leaves the more useful half of the sentence missing: an
 * agent that wrote to the wrong place needs to be told which place that was.
 * Failure is `null` rather than a throw, for the same reason as above: this
 * only ever decorates a result that has already happened.
 */
export function resolveWorkspaceByPath(dir: string | undefined): WorkspaceIdentity | null {
  if (!dir || !byPathResolver) return null;
  try {
    return byPathResolver(dir);
  } catch {
    return null;
  }
}
