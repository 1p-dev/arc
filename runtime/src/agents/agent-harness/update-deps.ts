/**
 * The real store, gates and announcement behind changing a harness agent's
 * settings (`update.ts`), for the page's RPC and the agent tool alike.
 */

import { loadConfig } from "../../config/config.js";
import { emitAgentsUpdated } from "../../infra/domain-events/publishers.js";
import { defaultHarnessCreationDeps } from "./creation-deps.js";
import { harnessOfferedModels } from "./offered-models.js";
import { getAgentHarness, setAgentHarness } from "./store.js";
import type { HarnessUpdateDeps } from "./update.js";

export function defaultHarnessUpdateDeps(): HarnessUpdateDeps {
  return {
    ...defaultHarnessCreationDeps(),
    getHarness: getAgentHarness,
    setHarness: setAgentHarness,
    announce: (agentId) => emitAgentsUpdated({ action: "harness_update", agentId }),
    offeredModels: async (row) => await harnessOfferedModels({ cfg: loadConfig(), row }),
    endSessions: async (agentId, reason) => {
      const { getAcpSessionManager } = await import("../../acp/control-plane/manager.js");
      return await getAcpSessionManager().endHarnessAgentSessions({ agentId, reason });
    },
    askForAccess: async (params) => {
      const { askForAccess } = await import("../tools/permission-request-tool.js");
      return await askForAccess(params);
    },
  };
}
