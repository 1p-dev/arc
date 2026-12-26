/**
 * `project.setup.create` -- the only runtime method the project setup path
 * registers. Moved out of `plugin/src/project-setup.ts` in chunk 08, body
 * VERBATIM; it needed nothing from the plugin runtime.
 *
 * The provisioning it calls is compensating: a Project whose mandatory
 * Workspace cannot be created is REMOVED again rather than left half-made, and
 * the two process-wide guards behind it (the setup lock and the create depth)
 * are what stop a second pass racing this one. See
 * `runtime/src/projects/setup.ts`.
 */

import { projectParentParam } from "../../projects/parent-param.js";
import { projectRefusalAnswer } from "../../projects/project-refusal.js";
import { createProvisionedProject, errorMessage, readAvatar, required } from "../../projects/setup.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

export const projectSetupHandlers: GatewayRequestHandlers = {
  "project.setup.create": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may create projects." });
      return;
    }
    try {
      const input = params ?? {};
      const result = await createProvisionedProject({
        name: required(input.name, "project_name_required"),
        description: typeof input.description === "string" || input.description === null ? input.description : null,
        ...(input.avatar !== undefined ? { avatar: readAvatar(input.avatar) } : {}),
        parentId: projectParentParam(input.parentId) ?? null,
      });
      respond(true, { ...result, created: true });
    } catch (error) {
      const message = errorMessage(error);
      respond(false, projectRefusalAnswer(error) ?? { error: message.split(":", 1)[0], message });
    }
  },
};
