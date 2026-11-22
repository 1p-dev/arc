/**
 * The live effects `harness_setup`'s report reads through. For the readiness: the config, the harness agents' rows, the
 * session start's own route decision (loaded the way the session manager loads it, on first use) and the Admin
 * Harnesses page's read of the list, over the loopback gateway as `harness_pools` reads it. For the CLI: the finder and
 * `npm` itself, run with no input so it never waits on the gateway's terminal.
 */

import { loadConfig } from "../../config/config.js";
import { type LoopbackGatewayClient, withLoopbackGateway } from "../../gateway/loopback/client.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { getAgentHarness, listAgentHarnesses } from "../agent-harness/store.js";
import { isAcpAgentAllowedByPolicy } from "../harness-permissions/index.js";
import { findHarnessCli, type HarnessCliDeps, harnessToolsPrefix } from "./cli-install.js";
import type { HarnessPoolRead, HarnessReadinessDeps } from "./setup-readiness-read.js";

export const DEFAULT_HARNESS_CLI_DEPS: HarnessCliDeps = {
  find: (harness) => findHarnessCli(harness),
  npm: async (args, timeoutMs) => {
    const run = await runCommandWithTimeout(["npm", ...args], { timeoutMs, input: "" });
    return {
      code: run.code,
      output: `${run.stdout}\n${run.stderr}`,
      timedOut: run.termination === "timeout" || run.termination === "no-output-timeout",
    };
  },
  prefix: () => harnessToolsPrefix(),
  prefixFromEnv: () => Boolean(process.env.NPM_CONFIG_PREFIX?.trim()),
};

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
