/**
 * `project.setup.create` -- the only gateway method the project setup path
 * registers. Moved out of `plugin/src/project-setup.ts` in chunk 08, body
 * VERBATIM; it needed nothing from the plugin runtime.
 *
 * The provisioning it calls is compensating: a Project whose mandatory
 * Workspace cannot be created is REMOVED again rather than left half-made, and
 * the two process-wide guards behind it (the setup lock and the create depth)
 * are what stop a second pass racing this one. See
 * `easyclaw/src/projects/setup.ts`.
 */

import {
  createProvisionedProject,
  errorMessage,
  readAvatar,
  required,
} from "../../projects/setup.js";
import type { GatewayRequestHandlers } from "./types.js";

export const projectSetupHandlers: GatewayRequestHandlers = {
  "project.setup.create": async ({ params, respond }) => {
    try {
      const input = (params ?? {}) as Record<string, unknown>;
      const result = await createProvisionedProject({
        name: required(input.name, "project_name_required"),
        description:
          typeof input.description === "string" || input.description === null
            ? input.description
            : null,
        ...(input.avatar !== undefined ? { avatar: readAvatar(input.avatar) } : {}),
      });
      respond(true, { ...result, created: true });
    } catch (error) {
      const message = errorMessage(error);
      respond(false, { error: message.split(":", 1)[0], message });
    }
  },
};
