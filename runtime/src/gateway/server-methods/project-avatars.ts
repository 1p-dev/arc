import { resolveStateDir } from "../../config/paths.js";
import { configureProjectAvatarStorage, searchProjectIcons, setProjectAvatar } from "../../projects/avatars.js";
import type { ProjectAvatar } from "../../projects/types.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * The `project.avatar.*` runtime methods: set a project's avatar descriptor
 * and search the Iconify catalogue for icon candidates.
 *
 * Core handlers since plugin-migration chunk 23 (bodies verbatim from
 * `registerProjectAvatarRpcs` in `projects/avatars.ts`, cutover batch 1). Both
 * resolve to the WRITE default they resolved to as plugin registrations. The
 * avatar STORAGE slot is a process-wide singleton the plugin's `/__avatars__`
 * route also configures; the idempotent configure below keeps these handlers
 * working whichever side touches it first, and keeps working when that route
 * moves.
 */

const ensureStorage = () => configureProjectAvatarStorage(resolveStateDir(process.env));

export const projectAvatarHandlers: GatewayRequestHandlers = {
  "project.avatar.set": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, undefined, {
        code: "owner_only",
        message: "Only an owner connection may change project avatars.",
      });
      return;
    }
    try {
      ensureStorage();
      const avatar = params?.avatar as ProjectAvatar | undefined;
      if (!avatar || avatar.kind === "image") {
        throw new Error("invalid_project_avatar");
      }
      const project = await setProjectAvatar(typeof params?.projectId === "string" ? params.projectId : "", avatar);
      respond(true, { project });
    } catch (error) {
      respond(false, undefined, {
        code: "project_avatar_set_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  "project.avatar.icons.search": async ({ params, respond }) => {
    try {
      ensureStorage();
      const icons = await searchProjectIcons(typeof params?.query === "string" ? params.query : "");
      respond(true, { icons });
    } catch (error) {
      respond(false, undefined, {
        code: "project_icon_search_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },
};
