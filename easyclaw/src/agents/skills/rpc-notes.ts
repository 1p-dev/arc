/**
 * `skills.notes` -- read a skill's accumulated notes for a human reader.
 *
 * Skill notes are the corrections agents collect while using a skill, and they
 * are attached to every load of it. Until now the only way to see them was to
 * ask an agent, so the Skills page reads them here instead. Read-only on
 * purpose: notes are written by `save_memory` and edited through the agent
 * that owns them, never from the operator UI.
 *
 * The homes and the precedence are NOT restated here. `readSkillNoteSources`
 * owns which files count, `resolveSkillWithContext` owns which body wins, and
 * this handler puts the same two questions in the same order the loader does
 * (tools/load.ts) so the page shows what an agent would actually read.
 */

import {
  groupSkillNoteSources,
  readSkillNoteSources,
  type SkillNoteSourceGroup,
} from "./notes.js";
import { resolveActiveProjectId, resolveSkillWithContext } from "./resolution.js";
import {
  readProjectSkillNotesAt,
  type ProjectSkillLibrary,
} from "../../projects/skills-store.js";
import { listConfiguredAgentWorkspaces } from "../registry/agent-workspace.js";
import type { RegisterGatewayMethod, SkillsRpcDeps } from "./rpc.js";

export interface SkillNotesPayload {
  name: string;
  /** The agent whose own notes were read, when the workspace names one. */
  agentId?: string;
  sources: SkillNoteSourceGroup[];
}

/**
 * Name the agent whose workspace these notes came from, so the page can label
 * them with something better than "an agent". An explicit id is taken as
 * given; otherwise the workspace is matched against the registered roster,
 * because the caller supplies a directory and only the roster can say whose it
 * is. No match means no name, never a guess.
 */
async function resolveNotesAgentId(
  explicitAgentId: string,
  workspaceDir: string | undefined,
): Promise<string | undefined> {
  if (explicitAgentId) return explicitAgentId;
  if (!workspaceDir) return undefined;
  const roster = await listConfiguredAgentWorkspaces();
  return roster.find((entry) => entry.workspaceDir === workspaceDir)?.agentId;
}

/** Register `skills.notes` alongside the rest of the skills RPC family. */
export function registerSkillNotesRpc(
  register: RegisterGatewayMethod,
  deps: SkillsRpcDeps,
): void {
  register("skills.notes", async ({ params, respond }) => {
    const { name, workspaceDir, agentId, sessionKey, projectId, scope } = (params ?? {}) as {
      name?: string;
      workspaceDir?: string;
      agentId?: string;
      sessionKey?: string;
      projectId?: string;
      scope?: { kind?: string; projectId?: string; library?: ProjectSkillLibrary };
    };
    if (!name || typeof name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(name)) {
      respond(false, { error: "name must be a slug of [a-zA-Z0-9_-]" });
      return;
    }

    const explicitAgentId = typeof agentId === "string" ? agentId.trim() : "";
    let wsDir = typeof workspaceDir === "string" && workspaceDir ? workspaceDir : undefined;
    if (!wsDir && explicitAgentId) {
      try {
        wsDir = await deps.resolveAgentWorkspaceDir(explicitAgentId);
      } catch {
        // Best-effort: without a workspace there are simply no agent notes.
      }
    }

    const scopedProjectId = scope?.kind === "project" ? scope.projectId : projectId;
    const hit = await resolveSkillWithContext(name, {
      sessionKey,
      projectId: scopedProjectId,
      workspaceDir: wsDir,
      agentId: explicitAgentId || undefined,
    });
    const sources = await readSkillNoteSources(name, {
      workspaceDir: wsDir,
      workspaceSkillDir: hit?.source === "workspace" ? hit.dir : undefined,
      projectSkillDir: hit?.projectId ? hit.dir : undefined,
    });

    // A project-owned body carries its own notes exclusively; every other body
    // can still have a project note overlay on top of the shared and agent
    // homes. Same rule, same order as a load.
    if (!hit?.projectId) {
      const overlayProjectId = resolveActiveProjectId({
        sessionKey,
        projectId: scopedProjectId,
        workspaceDir: wsDir,
        agentId: explicitAgentId || undefined,
      });
      if (overlayProjectId) {
        const overlay = await readProjectSkillNotesAt({
          projectId: overlayProjectId,
          library: "skills",
          name,
        });
        if (overlay.content?.trim()) sources.project = overlay.content;
      }
    }

    const notesAgentId = await resolveNotesAgentId(explicitAgentId, wsDir);
    const payload: SkillNotesPayload = {
      name,
      ...(notesAgentId ? { agentId: notesAgentId } : {}),
      sources: groupSkillNoteSources(sources),
    };
    respond(true, payload);
  });
}
