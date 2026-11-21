/**
 * The real checks behind making a harness agent (`creation.ts`): the same
 * ones a harness start makes (`team-chat/start-harness.ts`). Loaded only when
 * a creation names a harness, so `agent_create` loads none of them otherwise.
 */

import { loadConfig } from "../../config/config.js";
import { readMachine } from "../../machines/store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { isTurnFromInside } from "../pins/turn-from-inside.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import type { HarnessCreationDeps } from "./creation.js";

export function defaultHarnessCreationDeps(): HarnessCreationDeps {
  return {
    isTurnFromInside,
    mayStartHarness: async (sessionKey, cfg) =>
      (await import("../team-chat/start-harness.js")).sessionMayStartHarness(sessionKey, cfg),
    // A jailed agent, by its own block or the instance's default jail, fails closed while unreadable.
    isSessionSandboxed: (sessionKey) => isAgentJailed(resolveAgentIdFromSessionKey(sessionKey)),
    config: loadConfig,
    readMachine,
  };
}
