import { afterEach, beforeAll, beforeEach, vi } from "vitest";
import { forgetCopilotApiHosts } from "../../extensions/github-copilot/api-host.js";
import { withTempHome as withTempHomeBase } from "../../test/helpers/temp-home.js";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { MockFn } from "../test-utils/vitest-mock-fn.js";
import { AWS_ENVIRONMENT_KEYS } from "./aws-credentials.js";
import { resolveImplicitProviders } from "./models-config.providers.js";

/**
 * The budget for the one-off plugin-graph load below.
 *
 * Measured on the six-core dev box, 2026-09-05, in the lane worktree:
 *
 *   first resolvePluginProviders() in a fork, uncontended   54.3s
 *   every later call in that fork                           0.03s
 *   plugin discovery itself (the candidate scan)            0.15s
 *   the same first call with six forks running at once      87-146s
 *
 * `provider-resolution-timing.probe.test.ts` owns the reason it costs that
 * much: resolving one provider loads that plugin's whole import graph, 8,618
 * modules, and that is a guarded fact rather than a defect. Four plugins carry
 * almost all of it -- anthropic 22.9s, device-pair 16.0s, player-one-models 14.6s,
 * amazon-bedrock 9.2s of a 71.3s total across all eighty.
 *
 * So this is not a timeout that a healthy machine should ever reach: it is a
 * ceiling above the worst reading here (146s) and above the 183-202s the
 * timing probe records for the same graph on a busier lane, kept only so a
 * genuine hang still ends the run. Scaled by the lane multiplier for the
 * hosted runners (#692), which measure 2.5x this box.
 */
const PLUGIN_GRAPH_WARMUP_BUDGET_MS = scaleTestTimeout(300_000);

/**
 * Load the bundled plugin graph once per fork, before the first test runs.
 *
 * THE FLAKE THIS REMOVES (2026-09-05). `vitest.config.ts` sets no `isolate`,
 * so the default holds and every test FILE gets its own fork -- and every fork
 * pays that 54.3s graph load again, inside whichever test happens to call the
 * resolver first, against the 120s per-test budget. Six forks run at once on
 * this box, which stretches the load to 87-146s, so the 120s budget cuts
 * straight through the distribution: whichever files land above the line fail,
 * with `Test timed out in 120000ms`, and which ones those are is decided by
 * machine load rather than by anything in the code. Two runs of
 * `vitest run src/agents/models-config.providers` on the same tree failed six
 * files and then eleven, sharing five; a third run of it passed. Every file
 * passes alone, because 54.3s is comfortably inside 120s.
 *
 * The failures were never the same assertion, and never the same kind of
 * assertion -- they were only ever the first test in a file to reach the
 * resolver, which is the tell that the budget, not the unit, was what moved.
 *
 * Doing the load here gives that one-off its own budget and leaves each test's
 * 120s measuring its own work, which is 0.1-0.6s. The eleven non-provider
 * `models-config.*` files that share this harness were on the same knife edge
 * (first test 74-102s, all passing) and are covered by the same hook.
 *
 * It warms the plugin graph ALONE, through the same call
 * `resolveImplicitProviders` makes, and deliberately stops short of the rest
 * of the resolver. The loader's in-fork generation cache is keyed on the
 * plugin config and the path-shaped env, so the shape has to match or the
 * tests build a second generation and pay the load anyway; but going all the
 * way through `resolveImplicitProviders` would also construct the auth-profile
 * store, and `isAuthSingleStoreEnabled()` memoises its decision per process
 * from the HOME it first sees. Warming that early decided it against the
 * fork's base temp home instead of the one `withModelsTempHome` sets up, and
 * `models-config.providers.openai-codex.test.ts` -- which seeds a Codex OAuth
 * profile inside its own temp home -- stopped finding the profile at all.
 * Nothing here may resolve an auth path.
 *
 * A warm-up that fails is reported and swallowed: the file then behaves
 * exactly as it did before this hook existed, and
 * `models-config.e2e-harness.warmup.test.ts` is the control that the hook is
 * doing its job at all.
 */
beforeAll(async () => {
  try {
    // Imported here rather than at the top so this harness's static import
    // surface -- which twenty-nine test files pull in, several of them over
    // doubles of the plugin graph -- is exactly what it was.
    const { resolvePluginDiscoveryProviders } = await import("../plugins/provider-discovery.js");
    resolvePluginDiscoveryProviders({ env: snapshotImplicitProviderEnv() });
  } catch (err) {
    console.error(`[models-config harness] plugin graph warm-up failed, tests will pay it inline: ${String(err)}`);
  }
}, PLUGIN_GRAPH_WARMUP_BUDGET_MS);

export async function withModelsTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  return withTempHomeBase(fn, { prefix: "player-one-models-" });
}

export function installModelsConfigTestHooks(opts?: { restoreFetch?: boolean }) {
  let previousHome: string | undefined;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    previousHome = process.env.HOME;
  });

  afterEach(() => {
    process.env.HOME = previousHome;
    if (opts?.restoreFetch && originalFetch) {
      globalThis.fetch = originalFetch;
    }
  });
}

export async function withTempEnv<T>(vars: string[], fn: () => Promise<T>): Promise<T> {
  const previous: Record<string, string | undefined> = {};
  for (const envVar of vars) {
    previous[envVar] = process.env[envVar];
  }

  try {
    return await fn();
  } finally {
    for (const envVar of vars) {
      const value = previous[envVar];
      if (value === undefined) {
        delete process.env[envVar];
      } else {
        process.env[envVar] = value;
      }
    }
  }
}

export function unsetEnv(vars: string[]) {
  for (const envVar of vars) {
    delete process.env[envVar];
  }
}

export const COPILOT_TOKEN_ENV_VARS = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"];

export async function withUnsetCopilotTokenEnv<T>(fn: () => Promise<T>): Promise<T> {
  return withTempEnv(COPILOT_TOKEN_ENV_VARS, async () => {
    unsetEnv(COPILOT_TOKEN_ENV_VARS);
    return fn();
  });
}

/** The host GitHub's account read names in these tests (one of GitHub's Copilot hosts, as the extension requires). */
export const COPILOT_TEST_API_BASE_URL = "https://api.business.githubcopilot.com";

/**
 * GitHub's account read answering with the account's API host (`extensions/github-copilot/api-host.ts`). The host it
 * remembers per token is forgotten first, so each test reads it again.
 */
export function mockCopilotAccountRead(): MockFn {
  forgetCopilotApiHosts();
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ endpoints: { api: COPILOT_TEST_API_BASE_URL }, chat_enabled: true }),
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

export async function withCopilotGithubToken<T>(token: string, fn: (fetchMock: MockFn) => Promise<T>): Promise<T> {
  return withTempEnv(["COPILOT_GITHUB_TOKEN"], async () => {
    process.env.COPILOT_GITHUB_TOKEN = token;
    const fetchMock = mockCopilotAccountRead();
    return fn(fetchMock);
  });
}

export const MODELS_CONFIG_IMPLICIT_ENV_VARS = [
  "AI_GATEWAY_API_KEY",
  "CLOUDFLARE_AI_GATEWAY_API_KEY",
  "COPILOT_GITHUB_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "HF_TOKEN",
  "HUGGINGFACE_HUB_TOKEN",
  "MINIMAX_API_KEY",
  "MINIMAX_OAUTH_TOKEN",
  "MOONSHOT_API_KEY",
  "NVIDIA_API_KEY",
  "OLLAMA_API_KEY",
  "PLAYER_ONE_AGENT_DIR",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "PERPLEXITY_API_KEY",
  "PI_CODING_AGENT_DIR",
  "QIANFAN_API_KEY",
  "QIANFAN_TOKEN_PLAN_API_KEY",
  "MODELSTUDIO_API_KEY",
  "SYNTHETIC_API_KEY",
  "TOGETHER_API_KEY",
  "VOLCANO_ENGINE_API_KEY",
  "BYTEPLUS_API_KEY",
  "KILOCODE_API_KEY",
  "KIMI_API_KEY",
  "KIMICODE_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_PROJECT_ID",
  "VENICE_API_KEY",
  "VLLM_API_KEY",
  "XIAOMI_API_KEY",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "CLOUD_ML_REGION",
  // Avoid ambient AWS creds unintentionally registering Amazon Bedrock.
  ...AWS_ENVIRONMENT_KEYS,
];

export function snapshotImplicitProviderEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const source = env ?? process.env;
  const snapshot: NodeJS.ProcessEnv = {};

  for (const envVar of MODELS_CONFIG_IMPLICIT_ENV_VARS) {
    const value = source[envVar];
    if (value !== undefined) {
      snapshot[envVar] = value;
    }
  }

  return snapshot;
}

export async function resolveImplicitProvidersForTest(params: Parameters<typeof resolveImplicitProviders>[0]) {
  return await resolveImplicitProviders({
    ...params,
    env: snapshotImplicitProviderEnv(params.env),
  });
}

export const CUSTOM_PROXY_MODELS_CONFIG: PlayerOneConfig = {
  models: {
    providers: {
      "custom-proxy": {
        baseUrl: "http://localhost:4000/v1",
        api: "openai-completions",
        models: [
          {
            id: "llama-3.1-8b",
            name: "Llama 3.1 8B (Proxy)",
            api: "openai-completions",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 32000,
          },
        ],
      },
    },
  },
};
