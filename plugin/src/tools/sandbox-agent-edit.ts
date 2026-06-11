/**
 * sandbox_agent_edit -- single writer for mutating a sandboxed agent's
 * configuration from its owner.
 *
 * A sandboxed agent cannot modify its own tools / skills / knowledge /
 * shared workspaces. All such changes flow through this tool, which is
 * owner-gated (defaults to main). The tool is a thin wrapper that
 * dispatches to the underlying primitives (agent-tool-config, prompt-
 * config, workspace_write_file on the agent's workspace, sandbox-
 * workspace share/unshare).
 *
 * This gives us one place to audit, one place to refuse, and one place
 * to extend when new editable aspects get added.
 */
import { composeAgentsIntoConfig } from "../config-write.js";
import * as fs from "fs/promises";
import * as path from "path";
import { getConfigPath, workspaceDir } from "../openclaw-paths.js";

import { assertOwnerOrThrow } from "../agent-ownership.js";
import { setAgentToolConfig, deleteAgentToolConfig } from "../agent-tool-config.js";
import { isKnownGroup } from "../agent-groups.js";
import {
  insertShare,
  deleteShare,
  getShare,
  listSharesForAgent,
  mountPathForShare,
  mountShare,
  unmountShare,
} from "../sandbox-workspaces.js";
import { workspaceGet } from "./workspace-manager.js";
import { isAgentSandboxed } from "../agent-sandbox.js";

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

function agentWorkspaceDir(agentId: string): string {
  return workspaceDir(agentId);
}

function sanitiseKnowledgePath(relPath: string): string | null {
  // Must be inside KNOWLEDGE/ and must be a markdown file. No path traversal.
  if (!relPath || typeof relPath !== "string") return null;
  const normalised = relPath.replace(/\\/g, "/").replace(/^\.?\/+/, "");
  if (normalised.includes("..")) return null;
  if (!normalised.startsWith("KNOWLEDGE/")) return null;
  if (!/^KNOWLEDGE\/[a-z0-9][a-z0-9._-]{0,120}\.md$/i.test(normalised)) return null;
  return normalised;
}

async function readSandboxUser(agentId: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(getConfigPath(), "utf-8");
    const config = composeAgentsIntoConfig(JSON.parse(raw));
    const list = config?.agents?.list;
    if (!Array.isArray(list)) return null;
    const entry = list.find((a: { id: string; sandbox?: { ssh?: { target?: string } } }) => a.id === agentId);
    const target = entry?.sandbox?.ssh?.target;
    if (!target || typeof target !== "string") return null;
    const at = target.indexOf("@");
    if (at <= 0) return null;
    const user = target.slice(0, at);
    if (!/^[a-z][a-z0-9-]*$/.test(user)) return null;
    return user;
  } catch {
    return null;
  }
}

export function createSandboxAgentEditTool(callerAgentId: string) {
  return {
    name: "sandbox_agent_edit",
    label: "Edit a sandboxed agent",
    description:
      "Single writer for mutating a sandboxed agent's configuration from its owner. Supports: change tool group / allow / deny, replace ROLE.md or AGENTS.md, add/remove KNOWLEDGE/*.md files, share/unshare workspaces. Owner-only. Returns a summary of what changed.",
    parameters: {
      type: "object",
      required: ["agentId", "edits"],
      properties: {
        agentId: { type: "string", description: "Target sandboxed agent." },
        edits: {
          type: "object",
          description: "The edits to apply; all fields are optional. Unspecified fields are untouched.",
          properties: {
            group: { type: "string", description: "Tool group to assign (e.g. 'support', 'worker')." },
            alsoAllow: { type: "array", items: { type: "string" }, description: "Per-agent extra-allow tool names." },
            deny: { type: "array", items: { type: "string" }, description: "Per-agent deny tool names." },
            clearToolOverride: { type: "boolean", description: "If true, clear the operator tool override (fall back to role default)." },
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
              description: "Knowledge base edits. Each entry creates/replaces (content=string) or deletes (content=null).",
            },
            shareWorkspaces: {
              type: "array",
              items: { type: "string" },
              description: "Named workspace ids to share read-only with this agent.",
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
      if (!agentId) return err("missing_agent_id", "agentId is required");
      if (!edits || typeof edits !== "object") return err("missing_edits", "edits is required");

      try {
        assertOwnerOrThrow(callerAgentId, agentId);
      } catch (e) {
        return err("not_owner", e instanceof Error ? e.message : String(e));
      }

      if (!isAgentSandboxed(agentId)) {
        return err("not_sandboxed", `agent '${agentId}' is not sandboxed; use the regular edit tools instead`);
      }

      const workspace = agentWorkspaceDir(agentId);
      const summary: Record<string, unknown> = { agentId };

      // 1. Tool config
      if (edits.clearToolOverride) {
        try {
          await deleteAgentToolConfig(agentId);
          summary.toolOverride = "cleared";
        } catch (e) {
          return err("tool_clear_failed", e instanceof Error ? e.message : String(e));
        }
      } else if (edits.group || edits.alsoAllow || edits.deny) {
        const group = edits.group ?? "support";
        if (!isKnownGroup(group)) return err("invalid_group", `unknown group '${group}'`);
        try {
          const stored = await setAgentToolConfig(agentId, {
            group: group as Parameters<typeof setAgentToolConfig>[1]["group"],
            alsoAllow: edits.alsoAllow ?? [],
            deny: edits.deny ?? [],
          });
          summary.tools = stored;
        } catch (e) {
          return err("tool_set_failed", e instanceof Error ? e.message : String(e));
        }
      }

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

      // 4. Workspace shares
      if (Array.isArray(edits.shareWorkspaces) && edits.shareWorkspaces.length > 0) {
        const sandboxUser = await readSandboxUser(agentId);
        const shareResults: Array<{ workspaceId: string; action: string; error?: string; mountPath?: string }> = [];
        for (const workspaceId of edits.shareWorkspaces) {
          try {
            const existing = getShare(agentId, workspaceId);
            if (existing) {
              shareResults.push({ workspaceId, action: "already_shared", mountPath: existing.mountPath });
              continue;
            }
            const ws = await workspaceGet(workspaceId);
            if (!ws || !ws.localPath) {
              shareResults.push({ workspaceId, action: "failed", error: "workspace_not_found" });
              continue;
            }
            if (!sandboxUser) {
              shareResults.push({ workspaceId, action: "failed", error: "no_sandbox_user" });
              continue;
            }
            const mountPath = mountPathForShare(sandboxUser, ws.slug);
            insertShare({ agentId, workspaceId, sharedBy: callerAgentId, mountPath });
            await mountShare({ sandboxUser, sourcePath: ws.localPath, mountPath });
            shareResults.push({ workspaceId, action: "shared", mountPath });
          } catch (e) {
            shareResults.push({ workspaceId, action: "failed", error: e instanceof Error ? e.message : String(e) });
          }
        }
        summary.shares = shareResults;
      }
      if (Array.isArray(edits.unshareWorkspaces) && edits.unshareWorkspaces.length > 0) {
        const unshareResults: Array<{ workspaceId: string; action: string }> = [];
        for (const workspaceId of edits.unshareWorkspaces) {
          const existing = getShare(agentId, workspaceId);
          if (!existing) {
            unshareResults.push({ workspaceId, action: "not_shared" });
            continue;
          }
          await unmountShare(existing.mountPath);
          deleteShare(agentId, workspaceId);
          unshareResults.push({ workspaceId, action: "unshared" });
        }
        summary.unshares = unshareResults;
      }

      summary.sharesCurrent = listSharesForAgent(agentId).map((s) => ({
        workspaceId: s.workspaceId,
        mountPath: s.mountPath,
      }));

      return ok(summary);
    },
  };
}
