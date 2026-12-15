import * as fs from "fs/promises";
import { resolvePlayerOneConfigPath } from "../../../canon/paths.js";
/**
 * Plugin tools: sandbox_workspace_share + sandbox_workspace_unshare.
 *
 * Main-side tools for granting a sandboxed agent read access to a named
 * workspace. A share is a pure ACCESS GRANT (a DB row) -- the sandboxed
 * agent reads granted files through the host-side proxy tool
 * `sandbox_search_get_file` (see runtime/src/knowledge/sandbox-memory-search.ts). Nothing is
 * mounted or copied; revoking the row revokes access instantly.
 *
 * (The old bind-mount transport is retired -- see sandbox-workspaces.ts.)
 *
 * Owner-gated: the calling agent must be the owner of the target
 * sandboxed agent (`ownerAgentId`, default "main").
 */
import { composeAgentsIntoConfig } from "../../../config/mutate.js";
import { workspaceGet } from "../../../workspaces/manager.js";
import { deleteShare, getShare, listSharesForAgent } from "../../../workspaces/sandbox.js";
import { isAgentJailed } from "../../policy/local-resource-principal.js";
import { askForAccess } from "../../tools/permission-request-tool.js";
import type { OperatorDeviceTurn } from "../../tools/policy/operator-devices.js";
import { assertOwnerOrThrow } from "../ownership.js";
import { isEffectiveSandboxActive } from "../sandboxed-agents.js";

type AgentEntry = {
  id: string;
  sandbox?: {
    ssh?: { target?: string };
  };
};

async function readAgentEntryWithDefaults(
  agentId: string,
): Promise<{ entry: AgentEntry; defaultSandbox: unknown } | null> {
  try {
    const raw = await fs.readFile(resolvePlayerOneConfigPath(), "utf-8");
    const config = composeAgentsIntoConfig(JSON.parse(raw));
    const list = config?.agents?.list;
    if (!Array.isArray(list)) {
      return null;
    }
    const entry = list.find((a: AgentEntry) => a.id === agentId) ?? null;
    return entry ? { entry, defaultSandbox: config?.agents?.defaults?.sandbox } : null;
  } catch {
    return null;
  }
}

async function dirExists(p: string | undefined | null): Promise<boolean> {
  if (!p) {
    return false;
  }
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

function ok(payload: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function err(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message, ...extra }) }] };
}

/** How the granted agent actually consumes a share -- appended to responses so
 *  operators stop looking for a mount path that no longer exists. */
const ACCESS_HINT =
  'The agent reads it via its sandbox tools: sandbox_search_get_file({ workspace: "<id>" }) lists files, plus a path to read one (10KB windows).';

// ── sandbox_workspace_share ──────────────────────────────────────────

export function createSandboxWorkspaceShareTool(
  callerAgentId: string,
  ask: { sessionKey?: string; operatorDeviceTurn?: OperatorDeviceTurn; reason?: string } = {},
) {
  return {
    name: "sandbox_workspace_share",
    label: "Share workspace with sandboxed agent",
    description:
      "Ask the operator to give a sandboxed agent read access to a named workspace: a share is access to their files, so they answer on a card in this chat and you are told the answer. Once approved the agent reads the workspace's files host-side via its sandbox_search_get_file tool (no mounts, nothing copied). Owner-only (you must be the owner of the target agent). Taken away at once with sandbox_workspace_unshare.",
    parameters: {
      type: "object",
      required: ["agentId", "workspaceId"],
      properties: {
        agentId: {
          type: "string",
          description: "Target sandboxed agent id. Must have sandbox=true in its config.",
        },
        workspaceId: {
          type: "string",
          description: "Named workspace id to share. Use workspace_list to find it.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { agentId, workspaceId } = params as { agentId: string; workspaceId: string };
      if (!agentId || !workspaceId) {
        return err("missing_params", "agentId and workspaceId required");
      }

      // Owner check -- only main (or whoever owns this sandboxed agent) may share.
      try {
        assertOwnerOrThrow(callerAgentId, agentId);
      } catch (e) {
        return err("not_owner", e instanceof Error ? e.message : String(e));
      }

      const loaded = await readAgentEntryWithDefaults(agentId);
      if (!loaded) {
        return err("agent_not_found", `agent '${agentId}' not found in 1p.json`);
      }
      // The block's effective value (entry + defaults), not its presence. An agent
      // that opted out with `{mode: "off"}` is not sandboxed, so it is refused here
      // exactly as an agent with no active mode is: a share is only ever read back
      // through the jail's proxy tool, so granting one to a non-jailed agent serves
      // nothing (#649, the permissive face of the same confusion).
      if (!isEffectiveSandboxActive(loaded.entry, loaded.defaultSandbox)) {
        return err("not_sandboxed", `agent '${agentId}' is not sandboxed`);
      }

      const workspace = await workspaceGet(workspaceId);
      if (!workspace) {
        return err("workspace_not_found", `workspace '${workspaceId}' not found`);
      }
      if (!workspace.localPath) {
        return err("workspace_no_path", `workspace '${workspaceId}' has no localPath`);
      }

      // Canonical share key = the workspace UUID. `workspaceId` may arrive as a
      // slug OR an id; the consumer (sandbox_search_get_file) resolves the
      // workspace and looks the grant up by its resolved id, so a slug-keyed
      // row would never match. Normalise here so every row is id-keyed.
      const wsKey = workspace.id;
      const rootExists = await dirExists(workspace.localPath);

      // If already shared, re-validate the grant target instead of parroting
      // the row: a share whose workspace dir is gone grants nothing. Check the
      // canonical id AND the raw arg (tolerates any legacy slug-keyed row).
      const existing = getShare(agentId, wsKey) ?? getShare(agentId, workspaceId);
      if (existing) {
        return ok({
          share: existing,
          created: false,
          workspace_root_exists: rootExists,
          message: rootExists
            ? `already shared. ${ACCESS_HINT}`
            : `already shared, but the workspace's directory is MISSING on disk (${workspace.localPath}) -- the grant serves nothing until the files are restored.`,
        });
      }

      // Agents never give access themselves (private-repo/1p/plans/exec-approvals/
      // agent-permission-modes.md, section 9): the operator approves the share
      // on a card, and it is made then.
      const asked = await askForAccess({
        requesterId: callerAgentId,
        targetId: agentId,
        change: { kind: "workspaces", share: [wsKey] },
        reason: ask.reason ?? `so ${agentId} can read the ${workspace.slug ?? wsKey} workspace`,
        sessionKey: ask.sessionKey,
        operatorDeviceTurn: ask.operatorDeviceTurn,
      });
      if (!asked.ok) {
        return err("not_asked", asked.message);
      }
      return ok({
        requested: true,
        created: false,
        requestId: asked.requestId,
        workspace_root_exists: rootExists,
        message: rootExists
          ? asked.message
          : `${asked.message} Note: workspace '${workspace.slug}' has NO files on disk yet (${workspace.localPath}).`,
      });
    },
  };
}

// ── sandbox_workspace_unshare ────────────────────────────────────────

export function createSandboxWorkspaceUnshareTool(callerAgentId: string) {
  return {
    name: "sandbox_workspace_unshare",
    label: "Unshare workspace from sandboxed agent",
    description:
      "Revoke a sandboxed agent's read access to a named workspace. Removes the access-grant row; revocation is immediate. Idempotent -- safe to call if already unshared.",
    parameters: {
      type: "object",
      required: ["agentId", "workspaceId"],
      properties: {
        agentId: { type: "string" },
        workspaceId: { type: "string" },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { agentId, workspaceId } = params as { agentId: string; workspaceId: string };
      if (!agentId || !workspaceId) {
        return err("missing_params", "agentId and workspaceId required");
      }

      try {
        assertOwnerOrThrow(callerAgentId, agentId);
      } catch (e) {
        return err("not_owner", e instanceof Error ? e.message : String(e));
      }

      // Resolve to the canonical id so a slug arg still finds an id-keyed row,
      // and drop BOTH keys to also clear any legacy slug-keyed row.
      const ws = await workspaceGet(workspaceId);
      const wsKey = ws?.id ?? workspaceId;
      const existing = getShare(agentId, wsKey) ?? getShare(agentId, workspaceId);
      if (!existing) {
        return ok({ removed: false, message: "no share exists" });
      }

      deleteShare(agentId, wsKey);
      if (wsKey !== workspaceId) {
        deleteShare(agentId, workspaceId);
      }

      return ok({
        removed: true,
        message: `unshared workspace '${workspaceId}' from agent '${agentId}' -- access revoked immediately`,
      });
    },
  };
}

// ── sandbox_workspace_list (read-only convenience) ──────────────────

export function createSandboxWorkspaceListTool(callerAgentId: string) {
  return {
    name: "sandbox_workspace_list",
    label: "List workspaces shared with a sandboxed agent",
    description:
      "Return the named workspaces currently granted to a sandboxed agent, with whether each workspace's directory actually exists on disk (a grant over a missing directory serves nothing). Owner-only.",
    parameters: {
      type: "object",
      required: ["agentId"],
      properties: {
        agentId: { type: "string" },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { agentId } = params as { agentId: string };
      if (!agentId) {
        return err("missing_params", "agentId required");
      }
      // The same gate as its siblings: what a jailed agent can read is its
      // owner's business, and a jailed caller asking about any agent, itself
      // included, is refused before the owner question is even asked (review,
      // 2026-10-20). Before this the tool answered anybody about anybody.
      if (isAgentJailed(callerAgentId)) {
        return err("not_owner", "a sandboxed agent cannot list workspace shares");
      }
      try {
        assertOwnerOrThrow(callerAgentId, agentId);
      } catch (e) {
        return err("not_owner", e instanceof Error ? e.message : String(e));
      }
      const rows = listSharesForAgent(agentId);
      const shares: Array<Record<string, unknown>> = [];
      for (const row of rows) {
        const ws = await workspaceGet(row.workspaceId);
        shares.push({
          ...row,
          ...(ws?.slug ? { slug: ws.slug } : {}),
          workspace_root_exists: await dirExists(ws?.localPath),
        });
      }
      return ok({ agentId, shares, count: shares.length, hint: ACCESS_HINT });
    },
  };
}
