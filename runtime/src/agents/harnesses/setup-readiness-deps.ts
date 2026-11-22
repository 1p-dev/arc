/**
 * The live effects `harness_setup`'s report reads through. For the readiness: the config, the harness agents' rows, the
 * session start's own route decision (loaded the way the session manager loads it, on first use) and the Admin
 * Harnesses page's read of the list, over the loopback gateway as `harness_pools` reads it. For the CLI: one installer
 * for the whole process, so every caller shares its single flight and its pause after a failure, running npm as
 * `cli-install-npm.ts` holds it.
 */

import { loadConfig } from "../../config/config.js";
import { type LoopbackGatewayClient, withLoopbackGateway } from "../../gateway/loopback/client.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { getAgentHarness, listAgentHarnesses } from "../agent-harness/store.js";
import { isAcpAgentAllowedByPolicy } from "../harness-permissions/index.js";
import { runHarnessNpmInstall } from "./cli-install-npm.js";
import {
  createHarnessCliInstaller,
  findHarnessCli,
  type HarnessCliInstaller,
  harnessToolsPrefix,
} from "./cli-install.js";
import type { HarnessPoolRead, HarnessReadinessDeps } from "./setup-readiness-read.js";

export const DEFAULT_HARNESS_CLI_INSTALLER: HarnessCliInstaller = resolveGlobalSingleton(
  Symbol.for("player-one.harness-cli-installer"),
  () =>
    createHarnessCliInstaller({
      find: (harness) => findHarnessCli(harness),
      npm: (args, timeoutMs) => runHarnessNpmInstall(args, timeoutMs),
      prefix: () => harnessToolsPrefix(),
      now: () => Date.now(),
    }),
);

const loadRoute = async () => await import("../../acp/control-plane/harness-endpoint.runtime.js");

export const DEFAULT_HARNESS_READINESS_DEPS: HarnessReadinessDeps = {
  config: () => loadConfig(),
  allowed: (cfg, harness) => isAcpAgentAllowedByPolicy(cfg, harness),
  agentRow: (agentId) => getAgentHarness(agentId),
  agentRows: () => listAgentHarnesses(),
  routingAccount: async (params) => (await loadRoute()).harnessPoolRoutingAccount(params),
  servedModels: async (params) => await (await loadRoute()).readHarnessEndpointModels(params),
  poolView: async (harness) =>
    await withLoopbackGateway((client: LoopbackGatewayClient) =>
      client.request<HarnessPoolRead>("harnesses.pool.get", { harness }),
    ),
};
