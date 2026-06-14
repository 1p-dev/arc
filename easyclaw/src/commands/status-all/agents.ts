import fs from "node:fs/promises";
import path from "node:path";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import { listGatewayAgentsBasic } from "../../gateway/agent-list.js";

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function getAgentLocalStatuses(cfg: OpenClawConfig) {
  const agentList = listGatewayAgentsBasic(cfg);
  const now = Date.now();

  const agents = await Promise.all(
    agentList.agents.map(async (agent) => {
      const workspaceDir = (() => {
        try {
          return resolveAgentWorkspaceDir(cfg, agent.id);
        } catch {
          return null;
        }
      })();
      const bootstrapPending =
        workspaceDir != null ? await fileExists(path.join(workspaceDir, "BOOTSTRAP.md")) : null;
      const sessionsPath = resolveStorePath(cfg.session?.store, {
        agentId: agent.id,
      });
      // Point queries instead of materialising every session: the newest entry
      // (list is ordered by updated_at DESC) gives last-active, and count minus
      // the two structural keys gives the session total.
      const newestUpdatedAt = SessionStore.list(sessionsPath, { limit: 1 })[0]?.entry.updatedAt ?? 0;
      const lastUpdatedAt = newestUpdatedAt > 0 ? newestUpdatedAt : null;
      const lastActiveAgeMs = lastUpdatedAt ? now - lastUpdatedAt : null;
      const sessionsCount =
        SessionStore.count(sessionsPath) -
        (SessionStore.get(sessionsPath, "global") ? 1 : 0) -
        (SessionStore.get(sessionsPath, "unknown") ? 1 : 0);
      return {
        id: agent.id,
        name: agent.name,
        workspaceDir,
        bootstrapPending,
        sessionsPath,
        sessionsCount,
        lastUpdatedAt,
        lastActiveAgeMs,
      };
    }),
  );

  const totalSessions = agents.reduce((sum, a) => sum + a.sessionsCount, 0);
  const bootstrapPendingCount = agents.reduce((sum, a) => sum + (a.bootstrapPending ? 1 : 0), 0);
  return {
    defaultId: agentList.defaultId,
    agents,
    totalSessions,
    bootstrapPendingCount,
  };
}
