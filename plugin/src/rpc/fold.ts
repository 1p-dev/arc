import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import {
  foldAttach,
  foldDetach,
  foldGetProject,
  foldGetStats,
  foldHealth,
  foldListMemories,
  foldListProjects,
  foldReindex,
  foldSearch,
  foldStatus,
} from "../tools/fold-manager.js";

/**
 * Register every `fold.*` gateway method. Backs the UI's Fold panel —
 * lets operators attach a workspace to a Fold project for semantic
 * indexing, query memory across the project, detach when done.
 *
 * All nine handlers are thin wrappers around `./src/tools/fold-manager.js`
 * helpers; no shared closure state with the rest of the plugin.
 */
export function registerFoldRpcs(api: OpenClawPluginApi): void {
  api.registerGatewayMethod("fold.status", async ({ respond }: any) => {
    try {
      const status = foldStatus();
      if (status.configured) {
        const health = await foldHealth().catch(() => null);
        respond(true, { ...status, healthy: !!health, version: health?.version });
      } else {
        respond(true, status);
      }
    } catch (error) {
      respond(false, { error: "fold_status_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.projects", async ({ respond }: any) => {
    try {
      const result = await foldListProjects();
      respond(true, result);
    } catch (error) {
      respond(false, { error: "fold_projects_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.attach", async ({ params, respond }: any) => {
    const { workspaceId, slug, name, description, include, exclude } = params as {
      workspaceId: string;
      slug?: string;
      name?: string;
      description?: string;
      include?: string[];
      exclude?: string[];
    };
    try {
      const project = await foldAttach({ workspaceId, slug, name, description, include, exclude });
      respond(true, project);
    } catch (error) {
      respond(false, { error: "fold_attach_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.detach", async ({ params, respond }: any) => {
    const { workspaceId } = params as { workspaceId: string };
    try {
      const result = await foldDetach(workspaceId);
      respond(true, result);
    } catch (error) {
      respond(false, { error: "fold_detach_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.project", async ({ params, respond }: any) => {
    const { workspaceId } = params as { workspaceId: string };
    try {
      const project = await foldGetProject(workspaceId);
      respond(true, project);
    } catch (error) {
      respond(false, { error: "fold_project_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.stats", async ({ params, respond }: any) => {
    const { workspaceId } = params as { workspaceId: string };
    try {
      const stats = await foldGetStats(workspaceId);
      respond(true, stats);
    } catch (error) {
      respond(false, { error: "fold_stats_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.reindex", async ({ params, respond }: any) => {
    // force = full rebuild (re-summarise every file, full token spend). Omitted
    // or false keeps the cheap incremental pass. The UI gates force behind a
    // confirmation that shows the index size; see ui FoldPanel.
    const { workspaceId, force } = params as { workspaceId: string; force?: boolean };
    try {
      const result = await foldReindex(workspaceId, { force: !!force });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "fold_reindex_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.search", async ({ params, respond }: any) => {
    const { workspaceId, query, limit, min_score, source } = params as {
      workspaceId: string;
      query: string;
      limit?: number;
      min_score?: number;
      source?: "agent" | "file" | "git";
    };
    try {
      const result = await foldSearch(workspaceId, { query, limit, min_score, source });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "fold_search_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.memories", async ({ params, respond }: any) => {
    const { workspaceId, limit, offset } = params as { workspaceId: string; limit?: number; offset?: number };
    try {
      const result = await foldListMemories(workspaceId, { limit, offset });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "fold_memories_failed", message: (error as Error).message });
    }
  });
}
