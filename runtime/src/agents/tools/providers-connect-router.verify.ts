/**
 * Turn-path live verification for `providers` action=connect_router (T-68413971974e).
 *
 * Proves that a newly connected router actually serves a request using the exact same address and key resolution a
 * normal turn uses:
 * 1. Rebuild `models.json` via `ensurePlayerOneModelsJson` (so the store overlay updates `models.json`).
 * 2. Discover models and resolve the provider's model via `resolveModelWithRegistry` (the exact path turns and Test use).
 * 3. Verify the resolved root matches the confirmed router root before sending any secret over the wire.
 * 4. Resolve the credential through the sanctioned `resolveAccountConnection` seam for the newly connected `profileId`.
 * 5. Probe `GET <resolvedRoot>/v1/models` with the resolved key until HTTP 200 (or fail cleanly so the caller rolls back).
 */

import { loadConfig } from "../../config/config.js";
import { type RouterClientKeyResult, verifyRouterClientKey } from "../../gateway/router-panel/client-key.js";
import { normalizeRouterUpstreamRootUrl } from "../../gateway/router-panel/config.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { ensurePlayerOneModelsJson } from "../models-config.js";
import { resolveModelWithRegistry } from "../pi-embedded-runner/model.js";
import { discoverAuthStorage, discoverModels } from "../pi-model-discovery.js";
import { resolveAccountConnection } from "../providers/provider-access.js";

const CONNECT_CHECK_MODEL_ID = "__connect_check__";

export type VerifyRouterTurnConnectionParams = {
  provider: string;
  profileId: string;
  expectedRouterRoot: string;
};

export type VerifyRouterTurnConnectionDeps = {
  agentDir?: string;
  loadConfig?: typeof loadConfig;
  ensureModelsJson?: typeof ensurePlayerOneModelsJson;
  discoverAuthStorage?: typeof discoverAuthStorage;
  discoverModels?: typeof discoverModels;
  resolveModelWithRegistry?: typeof resolveModelWithRegistry;
  resolveAccountConnection?: typeof resolveAccountConnection;
  verifyClientKey?: typeof verifyRouterClientKey;
  fetchFn?: typeof fetch;
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
};

export async function verifyRouterConnectionThroughTurnPath(
  params: VerifyRouterTurnConnectionParams,
  deps: VerifyRouterTurnConnectionDeps = {},
): Promise<RouterClientKeyResult> {
  const agentDir = deps.agentDir ?? resolvePlayerOneCodingAgentDir();
  const cfg = (deps.loadConfig ?? loadConfig)();
  await (deps.ensureModelsJson ?? ensurePlayerOneModelsJson)(cfg, agentDir);
  const authStorage = (deps.discoverAuthStorage ?? discoverAuthStorage)(agentDir);
  const modelRegistry = await (deps.discoverModels ?? discoverModels)(authStorage, agentDir);
  const discovered = modelRegistry.getAll?.().find((entry) => entry.provider === params.provider);
  const modelId = discovered?.id ?? CONNECT_CHECK_MODEL_ID;
  const model = (deps.resolveModelWithRegistry ?? resolveModelWithRegistry)({
    provider: params.provider,
    modelId,
    modelRegistry,
    cfg,
    agentDir,
  });
  if (!model) {
    return { ok: false, message: `turn resolution found no model entry for ${params.provider}` };
  }
  const resolvedRoot = normalizeRouterUpstreamRootUrl(model.baseUrl);
  if (!resolvedRoot) {
    return { ok: false, message: `turn resolution produced no usable router address for ${params.provider}` };
  }
  if (resolvedRoot !== params.expectedRouterRoot) {
    return {
      ok: false,
      message: `turn resolution pointed ${params.provider} at ${resolvedRoot} instead of ${params.expectedRouterRoot}, so the new client key was not sent there`,
    };
  }
  const access = await (deps.resolveAccountConnection ?? resolveAccountConnection)({
    provider: model.provider,
    profileId: params.profileId,
    cfg,
    agentDir,
  });
  if (!access.ok) {
    return {
      ok: false,
      message: `turn credential resolution failed for ${params.profileId} (${access.reason})`,
    };
  }
  const apiKey = access.apiKey.trim(); // secret-scan-ok: resolved credential variable, not a literal
  if (!apiKey) {
    return { ok: false, message: `turn credential resolution returned no key for ${params.profileId}` };
  }
  return await (deps.verifyClientKey ?? verifyRouterClientKey)({
    routerRoot: resolvedRoot,
    clientKey: apiKey,
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.retryDelaysMs ? { retryDelaysMs: deps.retryDelaysMs } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
  });
}
