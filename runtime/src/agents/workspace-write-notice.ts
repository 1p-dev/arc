import { isWithin } from "../canon/paths.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import {
  resolveSessionProjectWorkspace,
  resolveWorkspaceByPath,
  type WorkspaceIdentity,
} from "./session-project-workspace.js";

/**
 * What a tool result says about where the file went.
 *
 * #615 twice over. First: a bare absolute path reads as unremarkable wherever
 * it points, so a file written to the wrong workspace looks exactly like one
 * written to the right one, and the operator has no way to tell. Second, and
 * this is what the live re-run proved: an agent in a project session passed
 * `workdir: ~/.openclaw/workspaces/main` EXPLICITLY, the write succeeded, and
 * nothing in the result contradicted it. Defaults do not help when the caller
 * overrides them, and neither does a tool description the agent has already
 * read and talked itself out of.
 *
 * So the tools do not redirect the write. The write goes exactly where it was
 * asked to go, and the RESULT says where that was -- and, when the session
 * belongs to a project and the file landed in the agent's own home instead,
 * says so in as many words. The operator asked for this shape deliberately:
 * tell the agent what it just did, rather than decide on its behalf.
 */
export type WorkspaceWriteNotice = {
  /** Line to put in front of the result, when there is anything to say. */
  text?: string;
  /** Name of the workspace the write landed in, when anything can name it. */
  workspace?: string;
};

export function workspaceWriteNotice(params: {
  /** Absolute directory the write landed in, or the command ran in. */
  targetDir: string | undefined;
  sessionKey: string | undefined;
  /** How to reach the project workspace from this tool, e.g. "omit workdir". */
  remedy: string;
  /**
   * What happened in `targetDir`. A file tool `wrote` a file there. A shell
   * command only `ran` there: it may have written nothing at all, so its
   * result must not say that something was written. On mai, a Gmail
   * attachment fetch whose `-o` gws ignores (the API answers JSON, not media)
   * wrote no file, and its result opened with "Written to /tmp"; the agent
   * then went looking for a file that never existed.
   */
  action?: "wrote" | "ran";
}): WorkspaceWriteNotice {
  const { targetDir, sessionKey, remedy } = params;
  const ran = params.action === "ran";
  if (!targetDir) {
    return {};
  }

  const project = resolveSessionProjectWorkspace(sessionKey);
  const landed = resolveWorkspaceByPath(targetDir);

  if (!project) {
    // No project: nothing to contrast with, so the result just names where the
    // file went, when anything can name it.
    return landed ? { text: `[workspace: ${landed.workspaceName}]`, workspace: landed.workspaceName } : {};
  }

  if (isInside(targetDir, project.workspaceDir)) {
    return { text: `[workspace: ${project.workspaceName}]`, workspace: project.workspaceName };
  }

  // The case the bug lives in. `landed` is usually the agent's own workspace;
  // when nothing can name it, the path is still better than silence.
  const where = landed ? describeLanded(landed, sessionKey) : targetDir;
  return {
    text: ran
      ? `Ran in ${where}, not the project workspace (${project.workspaceName}). ` +
        `To run in the project workspace, ${remedy}.`
      : `Written to ${where}, not the project workspace (${project.workspaceName}). ` +
        `To write to the project workspace, ${remedy}.`,
    workspace: landed?.workspaceName,
  };
}

/**
 * The workspace a write landed in, in words that say whose it is. Only the
 * calling agent's own workspace is "your agent workspace": on ai.host.example.com
 * (v0.3.282 shakedown) a run in a Workspace of the session's own project was
 * called that, which reads as the agent having wandered off home.
 */
function describeLanded(landed: WorkspaceIdentity, sessionKey: string | undefined): string {
  if (!landed.agentId) {
    return `the ${landed.workspaceName} Workspace`;
  }
  const caller = parseAgentSessionKey(sessionKey)?.agentId;
  return caller && caller === landed.agentId.toLowerCase()
    ? `your agent workspace (${landed.workspaceName})`
    : `agent ${landed.agentId}'s workspace (${landed.workspaceName})`;
}

/**
 * Through the canon API: the root is the project's persisted
 * `workspaces.localPath` and the target is the directory a tool actually wrote
 * to, which may be an agent-supplied workdir or a resolver-derived workspace.
 * This module's own docblock names the failure (#615) -- raw, an agent writing
 * to `~/.openclaw/workspaces/main` was told it had missed the project
 * workspace that IS that directory.
 */
function isInside(target: string, root: string): boolean {
  return isWithin(root, target);
}
