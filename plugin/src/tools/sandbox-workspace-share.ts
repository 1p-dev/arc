/**
 * Plugin tools: sandbox_workspace_share + sandbox_workspace_unshare.
 *
 * Main-side tools for granting a sandboxed agent read-only access to a
 * named workspace. Writes the DB row, calls the sandbox-agent CLI to
 * create the bind-mount, returns the resolved mount path.
 *
 * Owner-gated: the calling agent must be the owner of the target
 * sandboxed agent (`ownerAgentId`, default "main").
 */
import { composeAgentsIntoConfig } from "../config-write.js";
import * as fs from "fs/promises";
import { getConfigPath } from "../openclaw-paths.js";

import { assertOwnerOrThrow } from "../agent-ownership.js";
import { workspaceGet } from "./workspace-manager.js";
import {
  insertShare,
  deleteShare,
  getShare,
  listSharesForAgent,
  mountPathForShare,
  mountShare,
  unmountShare,
} from "../sandbox-workspaces.js";

type AgentEntry = {
  id: string;
  sandbox?: {
    ssh?: { target?: string };
  };
};

async function readAgentEntry(agentId: string): Promise<AgentEntry | null> {
  try {
    const raw = await fs.readFile(getConfigPath(), "utf-8");
    const config = composeAgentsIntoConfig(JSON.parse(raw));
    const list = config?.agents?.list;
    if (!Array.isArray(list)) return null;
    return list.find((a: AgentEntry) => a.id === agentId) ?? null;
  } catch {
    return null;
  }
}

/**
 * Parse the sandbox uid / user from an agent entry's sandbox block.
 * SSH target looks like "oc-support@127.0.0.1" -- we take the part
 * before the '@'.
 */
function sandboxUserFromEntry(entry: AgentEntry): string | null {
  const target = entry.sandbox?.ssh?.target;
  if (!target || typeof target !== "string") return null;
  const at = target.indexOf("@");
  if (at <= 0) return null;
  const user = target.slice(0, at);
  if (!/^[a-z][a-z0-9-]*$/.test(user)) return null;
  return user;
}

function ok(payload: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function err(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message, ...extra }) }] };
}

// ── sandbox_workspace_share ──────────────────────────────────────────

export function createSandboxWorkspaceShareTool(callerAgentId: string) {
  return {
    name: "sandbox_workspace_share",
    label: "Share workspace with sandboxed agent",
    description:
      "Grant a sandboxed agent read-only access to a named workspace. Creates a DB row and a read-only bind-mount at /home/<sandbox-user>/workspaces/<workspace-slug>/. Owner-only (you must be the owner of the target agent). Reversible via sandbox_workspace_unshare.",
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
      if (!agentId || !workspaceId) return err("missing_params", "agentId and workspaceId required");

      // Owner check -- only main (or whoever owns this sandboxed agent) may share.
      try {
        assertOwnerOrThrow(callerAgentId, agentId);
      } catch (e) {
        return err("not_owner", e instanceof Error ? e.message : String(e));
      }

      const entry = await readAgentEntry(agentId);
      if (!entry) return err("agent_not_found", `agent '${agentId}' not found in openclaw.json`);
      if (!entry.sandbox) return err("not_sandboxed", `agent '${agentId}' is not sandboxed`);

      const sandboxUser = sandboxUserFromEntry(entry);
      if (!sandboxUser) return err("bad_sandbox_entry", `could not parse sandbox user from agent '${agentId}'`);

      const workspace = await workspaceGet(workspaceId);
      if (!workspace) return err("workspace_not_found", `workspace '${workspaceId}' not found`);
      if (!workspace.localPath) return err("workspace_no_path", `workspace '${workspaceId}' has no localPath`);

      // If already shared, return the existing row (idempotent-ish).
      const existing = getShare(agentId, workspaceId);
      if (existing) {
        return ok({ share: existing, created: false, message: "already shared" });
      }

      const mountPath = mountPathForShare(sandboxUser, workspace.slug);

      // Create DB row first -- if the mount fails, we'll have a stale row,
      // but reconcileMountsOnStartup retries on next boot. Remove the row
      // if the caller explicitly unshares.
      const share = insertShare({
        agentId,
        workspaceId,
        sharedBy: callerAgentId,
        mountPath,
      });

      try {
        await mountShare({
          sandboxUser,
          sourcePath: workspace.localPath,
          mountPath,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Classify before promising recovery: a capability/permission refusal
        // is NOT retryable — boot reconcile re-runs this exact mount and fails
        // the same way forever (k8s pods lack CAP_SYS_ADMIN; live incident:
        // easy-support-2, 2026-07-03). The old unconditional "reconcile will
        // retry" hint sent the agent and operator chasing a recovery path
        // that does not exist.
        const capabilityFailure = /cannot mount|not permitted|permission denied|password is required/i.test(msg);
        return err(
          "mount_failed",
          msg,
          {
            share,
            hint: capabilityFailure
              ? "This host cannot create bind mounts (container without CAP_SYS_ADMIN) — restarts/reconcile will NOT fix it; the share stays configured for when a working share transport lands. Unshare to remove. Meanwhile give the agent its knowledge via KNOWLEDGE/ files in its own workspace (always loaded, mount-independent)."
              : "DB row created; reconcile will retry on next startup, or unshare to remove.",
          },
        );
      }

      return ok({
        share,
        created: true,
        message: `workspace '${workspace.slug}' shared read-only at ${mountPath}`,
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
      "Revoke a sandboxed agent's read-only access to a named workspace. Removes the DB row and tears down the bind-mount. Idempotent -- safe to call if already unshared.",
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
      if (!agentId || !workspaceId) return err("missing_params", "agentId and workspaceId required");

      try {
        assertOwnerOrThrow(callerAgentId, agentId);
      } catch (e) {
        return err("not_owner", e instanceof Error ? e.message : String(e));
      }

      const existing = getShare(agentId, workspaceId);
      if (!existing) {
        return ok({ removed: false, message: "no share exists" });
      }

      // Tear down mount first (best-effort), then drop the row.
      await unmountShare(existing.mountPath);
      deleteShare(agentId, workspaceId);

      return ok({
        removed: true,
        message: `unshared workspace '${workspaceId}' from agent '${agentId}'`,
      });
    },
  };
}

// ── sandbox_workspace_list (read-only convenience) ──────────────────

export function createSandboxWorkspaceListTool() {
  return {
    name: "sandbox_workspace_list",
    label: "List workspaces shared with a sandboxed agent",
    description:
      "Return the list of named workspaces currently shared with a sandboxed agent. Includes mountPath, sharedAt, and sharedBy for each entry.",
    parameters: {
      type: "object",
      required: ["agentId"],
      properties: {
        agentId: { type: "string" },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { agentId } = params as { agentId: string };
      if (!agentId) return err("missing_params", "agentId required");
      const shares = listSharesForAgent(agentId);
      return ok({ agentId, shares, count: shares.length });
    },
  };
}
