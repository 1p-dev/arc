/**
 * The real checks behind making a harness agent (`creation.ts`): the same
 * ones a harness start makes, read by the harness rules
 * (`agents/harness-permissions/start.ts`). Loaded only when a creation names a
 * harness, so `agent_create` loads none of them otherwise.
 */

import { loadConfig } from "../../config/config.js";
import { listDevicePairing } from "../../infra/device-pairing.js";
import { listMachines, readMachine } from "../../machines/store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { sessionMayStartHarness } from "../harness-permissions/index.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import { readRoutingProfile } from "../routing/profiles.js";
import type { HarnessCreationDeps } from "./creation.js";

export function defaultHarnessCreationDeps(): HarnessCreationDeps {
  return {
    mayStartHarness: sessionMayStartHarness,
    // A jailed agent, by its own block or the instance's default jail, fails closed while unreadable.
    isSessionSandboxed: (sessionKey) => isAgentJailed(resolveAgentIdFromSessionKey(sessionKey), { sessionKey }),
    config: loadConfig,
    readMachine,
    listMachines,
    routingProfileExists: (id) => readRoutingProfile(id) !== undefined,
    routingProfileModels: (id) => readRoutingProfile(id)?.models,
    // The pairing keeps the platform its Sidekick last named, so a computer that is offline now still answers.
    computerPlatform: async (nodeId) =>
      (await listDevicePairing()).paired.find((device) => device.deviceId === nodeId)?.platform,
    // Loaded only for an agent's choice of a profile: it asks the gateway how each row bills.
    profileBillingAhead: async (before, after) =>
      (
        await (await import("../tools/routing-billing-ahead.js")).billingPutAhead("default", [...after], before)
      ).ahead.map((row) => `${row.provider}/${row.id}`),
    // Loaded only for a harness agent on Arc's account made with no model: it reads the accounts and the endpoint.
    arcDefaultModel: async ({ harness, among }) =>
      await (
        await import("../../gateway/harness-pool/default-model.js")
      ).harnessArcDefaultModel({ harness, cfg: loadConfig(), among }),
  };
}
