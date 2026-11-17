/**
 * Fold Community's spaces part: the projects a key reaches on a server the
 * operator runs. Fold Community says no level and bills nothing, so a project
 * is listed by its durable id, name and description alone.
 */

import { FoldClient } from "../../knowledge/fold-client.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import type { SpacesPart } from "../types.js";

export const foldCommunitySpaces: SpacesPart = {
  noun: { one: "project", many: "projects" },
  reportsHeld: false,
  async list(account) {
    try {
      const { projects } = await account.key((credential) => new FoldClient(account.url, credential).listProjects());
      return projects.map((project) => ({
        id: project.id,
        title: project.name || project.slug,
        summary: project.description ?? "",
      }));
    } catch {
      throw new FoldSourcesError(
        "fold_server_unavailable",
        "Arc could not list the projects on that Fold Community server. Check its address and key.",
      );
    }
  },
};
