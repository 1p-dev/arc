/**
 * sandbox_agent_edit -- single writer for mutating a sandboxed agent's
 * configuration from its owner.
 *
 * A sandboxed agent cannot modify its own skills / knowledge / shared
 * workspaces. Such changes flow through this tool, which is owner-gated
 * (defaults to main). Its tools are pinned by its jail, and a new workspace
 * share is access to the operator's files, so the owner asks the operator
 * for a share (a permission request) rather than making it
 * (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 9).
 *
 * This gives us one place to audit, one place to refuse, and one place
 * to extend when new editable aspects get added.
 */
import * as fs from "fs/promises";
import * as path from "path";
import { workspaceGet } from "../../../workspaces/manager.js";
import { deleteShare, getShare, listSharesForAgent } from "../../../workspaces/sandbox.js";
import { isAgentJailed } from "../../policy/local-resource-principal.js";
import { ENGRAM_AGENT_ID } from "../../policy/system-agents.js";
import { resolveAgentWorkspaceDir } from "../../registry/agent-workspace.js";
import { askForAccess } from "../../tools/permission-request-tool.js";
import type { OperatorDeviceTurn } from "../../tools/policy/operator-devices.js";
import { assertOwnerOrThrow } from "../ownership.js";
type Edits = {
  group?: string;
  alsoAllow?: string[];
  deny?: string[];
  clearToolOverride?: boolean;
  roleMd?: string;
  agentsMd?: string;
  knowledge?: Array<{ path: string; content: string | null }>;
  shareWorkspaces?: string[];
  unshareWorkspaces?: string[];
};

function ok(payload: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function err(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message, ...extra }) }] };
}

function sanitiseKnowledgePath(relPath: string): string | null {
  // Must be inside KNOWLEDGE/ and must be a markdown file. No path traversal.
  if (!relPath || typeof relPath !== "string") {
    return null;
  }
  const normalised = relPath.replace(/\\/g, "/").replace(/^\.?\/+/, "");
  if (normalised.includes("..")) {
    return null;
  }
  if (!normalised.startsWith("KNOWLEDGE/")) {
    return null;
  }
  if (!/^KNOWLEDGE\/[a-z0-9][a-z0-9._-]{0,120}\.md$/i.test(normalised)) {
    return null;
  }
  return normalised;
}

export function createSandboxAgentEditTool(
  callerAgentId: string,
  config?: unknown,
  ask: { sessionKey?: string; operatorDeviceTurn?: OperatorDeviceTurn } = {},
) {
  return {
    name: "sandbox_agent_edit",
    label: "Edit a sandboxed agent",
    description:
      "Single writer for a sandboxed agent's content from its owner: replace ROLE.md or AGENTS.md, add or remove KNOWLEDGE/*.md files, and stop sharing workspaces. Sharing a workspace gives the agent the operator's files, so shareWorkspaces asks the operator, who answers on a card in this chat. Its tools are fixed by its jail and cannot be changed here. Owner-only. Returns a summary of what changed.",
    parameters: {
      type: "object",
      required: ["agentId", "edits"],
      properties: {
        agentId: { type: "string", description: "Target sandboxed agent." },
        edits: {
          type: "object",
          description: "The edits to apply; all fields are optional. Unspecified fields are untouched.",
          properties: {
            group: { type: "string", description: "Not accepted: a sandboxed agent's tools are fixed by its jail." },
            alsoAllow: {
              type: "array",
              items: { type: "string" },
              description: "Not accepted: a sandboxed agent's tools are fixed by its jail.",
            },
            deny: {
              type: "array",
              items: { type: "string" },
              description: "Not accepted: a sandboxed agent's tools are fixed by its jail.",
            },
            clearToolOverride: {
              type: "boolean",
              description: "Not accepted: a sandboxed agent's tools are fixed by its jail.",
            },
            roleMd: { type: "string", description: "Full new contents for ROLE.md (replaces)." },
            agentsMd: { type: "string", description: "Full new contents for AGENTS.md (replaces)." },
            knowledge: {
              type: "array",
              items: {
                type: "object",
                required: ["path"],
                properties: {
                  path: { type: "string", description: "Path under KNOWLEDGE/, e.g. 'KNOWLEDGE/refund-policy.md'." },
                  content: {
                    type: ["string", "null"],
                    description: "New content for the file, or null to delete it.",
                  },
                },
              },
              description:
                "Knowledge base edits. Each entry creates/replaces (content=string) or deletes (content=null).",
            },
            shareWorkspaces: {
              type: "array",
              items: { type: "string" },
              description:
                "Named workspace ids to share read-only with this agent. Asks the operator, who answers on a card; shared once approved.",
            },
            unshareWorkspaces: {
              type: "array",
              items: { type: "string" },
              description: "Named workspace ids to stop sharing.",
            },
          },
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { agentId, edits } = params as { agentId: string; edits: Edits };
      if (!agentId) {
        return err("missing_agent_id", "agentId is required");
      }
      if (agentId === ENGRAM_AGENT_ID) {
        return err("protected_system_agent", "Engram's system configuration is fixed.");
      }
      if (!edits || typeof edits !== "object") {
        return err("missing_edits", "edits is required");
      }

      try {
        assertOwnerOrThrow(callerAgentId, agentId);
      } catch (e) {
        return err("not_owner", e instanceof Error ? e.message : String(e));
      }

      if (!isAgentJailed(agentId)) {
        return err("not_sandboxed", `agent '${agentId}' is not sandboxed; use the regular edit tools instead`);
      }

      // 1. Tools. A sandboxed agent's tools are pinned by its jail
      // (`resolveAgentTools`), so an edit here was stored and never used; and
      // agents never change permissions (private-repo/1p/plans/exec-approvals/
      // agent-permission-modes.md, section 9). Refused before anything else
      // is written.
      if (edits.clearToolOverride || edits.group || edits.alsoAllow || edits.deny) {
        return err(
          "tools_fixed",
          `${agentId}'s tools are fixed by its sandbox and cannot be changed here; nothing was changed. Share workspaces with it through shareWorkspaces, which asks the operator.`,
        );
      }

      const workspace = await resolveAgentWorkspaceDir(agentId, { config });
      const summary: Record<string, unknown> = { agentId };

      // 2. ROLE.md / AGENTS.md
      if (typeof edits.roleMd === "string") {
        await fs.mkdir(workspace, { recursive: true });
        await fs.writeFile(path.join(workspace, "ROLE.md"), edits.roleMd, "utf-8");
        summary.roleMd = "updated";
      }
      if (typeof edits.agentsMd === "string") {
        await fs.mkdir(workspace, { recursive: true });
        await fs.writeFile(path.join(workspace, "AGENTS.md"), edits.agentsMd, "utf-8");
        summary.agentsMd = "updated";
      }

      // 3. KNOWLEDGE/
      if (Array.isArray(edits.knowledge) && edits.knowledge.length > 0) {
        const results: Array<{ path: string; action: string; error?: string }> = [];
        for (const entry of edits.knowledge) {
          const sanitised = sanitiseKnowledgePath(entry.path);
          if (!sanitised) {
            results.push({ path: entry.path, action: "rejected", error: "invalid_path" });
            continue;
          }
          const full = path.join(workspace, sanitised);
          try {
            if (entry.content === null) {
              await fs.rm(full, { force: true });
              results.push({ path: sanitised, action: "deleted" });
            } else if (typeof entry.content === "string") {
              await fs.mkdir(path.dirname(full), { recursive: true });
              await fs.writeFile(full, entry.content, "utf-8");
              results.push({ path: sanitised, action: "written" });
            } else {
              results.push({ path: sanitised, action: "rejected", error: "invalid_content" });
            }
          } catch (e) {
            results.push({ path: sanitised, action: "failed", error: e instanceof Error ? e.message : String(e) });
          }
        }
        summary.knowledge = results;
      }

      // 4. Workspace shares -- pure access grants (DB rows) served host-side
      // by the agent's sandbox_search_get_file tool. Nothing is mounted. A
      // share gives the agent the operator's files, so it is asked for, and
      // made when the operator approves; taking one away is immediate.
      if (Array.isArray(edits.shareWorkspaces) && edits.shareWorkspaces.length > 0) {
        const asked = await askForAccess({
          requesterId: callerAgentId,
          targetId: agentId,
          change: { kind: "workspaces", share: edits.shareWorkspaces },
          reason: `so ${agentId} can read ${edits.shareWorkspaces.join(", ")}`,
          sessionKey: ask.sessionKey,
          operatorDeviceTurn: ask.operatorDeviceTurn,
        });
        summary.shares = asked.ok
          ? { requested: true, requestId: asked.requestId, message: asked.message }
          : { requested: false, message: asked.message };
      }
      if (Array.isArray(edits.unshareWorkspaces) && edits.unshareWorkspaces.length > 0) {
        const unshareResults: Array<{ workspaceId: string; action: string }> = [];
        for (const workspaceId of edits.unshareWorkspaces) {
          const ws = await workspaceGet(workspaceId);
          const wsKey = ws?.id ?? workspaceId;
          const existing = getShare(agentId, wsKey) ?? getShare(agentId, workspaceId);
          if (!existing) {
            unshareResults.push({ workspaceId, action: "not_shared" });
            continue;
          }
          deleteShare(agentId, wsKey);
          if (wsKey !== workspaceId) {
            deleteShare(agentId, workspaceId);
          }
          unshareResults.push({ workspaceId, action: "unshared" });
        }
        summary.unshares = unshareResults;
      }

      summary.sharesCurrent = listSharesForAgent(agentId).map((s) => ({
        workspaceId: s.workspaceId,
      }));

      return ok(summary);
    },
  };
}
