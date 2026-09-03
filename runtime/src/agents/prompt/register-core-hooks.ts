/**
 * The three prompt hooks register onto the runtime's own hook registry
 * (`plugins/core-registrations.ts`) from HERE, at import, rather than being
 * named by that registry: the registry sits on every plugin-sdk seam's graph
 * and naming the builder there would drag its whole cone into every plugin
 * module's budget. The agent runner (`pi-embedded-runner/run/attempt.ts`,
 * which asks the runner for `before_prompt_build`) and the bootstrap trigger
 * (`agents/bootstrap-hooks.ts`, which fires `agent:bootstrap`) import this
 * module for its side effect, so every process that can run a turn has the
 * hooks and no plugin-sdk seam does. Plugin-migration chunk 22.
 *
 * Order matters and is the order `plugin/index.ts` used to call these in.
 */

import { registerCoreHookInstallers } from "../../plugins/core-registrations.js";
import { installAssistantImagesHook } from "../../sessions/assistant-images-hooks.js";
import { installAgentBootstrapHook } from "./bootstrap-hook.js";
import { installPromptBuilderHook } from "./builder-hook.js";

registerCoreHookInstallers([
  installAgentBootstrapHook,
  installAssistantImagesHook,
  installPromptBuilderHook,
]);
