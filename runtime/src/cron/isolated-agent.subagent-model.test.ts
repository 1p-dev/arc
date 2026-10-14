import "./isolated-agent.mocks.js";
import { mkdtempSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { withTempHome as withTempHomeHelper } from "../../test/helpers/temp-home.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import { CURATED } from "../catalog/curated-models.js";
import type { CliDeps } from "../cli/deps.js";
import type { PlayerOneConfig } from "../config/config.js";
import { type SessionEntry, SessionStore } from "../config/sessions.js";
import { runCronIsolatedAgentTurn } from "./isolated-agent.js";
import type { CronJob } from "./types.js";

// Derive from the curated catalogue by role instead of pinning model ids that
// drift each release -- that drift is what made these tests go stale. The main
// model is a provider's recommended row, which the fixtures route to.
const MAIN_MODEL = realCatalogue.recommended("anthropic");
const MAIN_MODEL_REF = MAIN_MODEL.ref;
const OPENAI_OVERRIDE_REF = `openai/${CURATED.openai[0].id}`;

async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  return withTempHomeHelper(fn, { prefix: "player-one-cron-submodel-" });
}

async function writeSessionStore(home: string) {
  const dir = path.join(home, ".1p", "sessions");
  await fs.mkdir(dir, { recursive: true });
  const storePath = path.join(dir, "sessions.json");
  await SessionStore.upsert(storePath, "agent:main:main", {
    sessionId: "main-session",
    updatedAt: Date.now(),
    lastProvider: "webchat",
    lastTo: "",
  } as unknown as SessionEntry);
  return storePath;
}

function makeCfg(home: string, storePath: string, overrides: Partial<PlayerOneConfig> = {}): PlayerOneConfig {
  const base: PlayerOneConfig = {
    agents: {
      defaults: {
        model: MAIN_MODEL_REF,
        workspace: path.join(home, "player-one"),
      },
    },
    session: { store: storePath, mainKey: "main" },
  } as PlayerOneConfig;
  return { ...base, ...overrides };
}

function makeDeps(): CliDeps {
  return {
    sendMessageWhatsApp: vi.fn(),
    sendMessageTelegram: vi.fn(),
    sendMessageDiscord: vi.fn(),
    sendMessageSlack: vi.fn(),
    sendMessageSignal: vi.fn(),
    sendMessageIMessage: vi.fn(),
  };
}

function makeJob(): CronJob {
  const now = Date.now();
  return {
    id: "job-sub",
    name: "subagent-model-job",
    enabled: true,
    createdAtMs: now,
    updatedAtMs: now,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "do work" },
    state: {},
  };
}

function mockEmbeddedAgent() {
  vi.mocked(runEmbeddedPiAgent).mockResolvedValue({
    payloads: [{ text: "ok" }],
    meta: {
      durationMs: 5,
      agentMeta: { sessionId: "s", provider: "p", model: "m" },
    },
  });
}

async function runSubagentModelCase(params: {
  home: string;
  cfgOverrides?: Partial<PlayerOneConfig>;
  jobModelOverride?: string;
}) {
  const storePath = await writeSessionStore(params.home);
  mockEmbeddedAgent();
  const job = makeJob();
  if (params.jobModelOverride) {
    job.payload = { kind: "agentTurn", message: "do work", model: params.jobModelOverride };
  }

  await runCronIsolatedAgentTurn({
    cfg: makeCfg(params.home, storePath, params.cfgOverrides),
    deps: makeDeps(),
    job,
    message: "do work",
    sessionKey: "cron:job-sub",
    lane: "cron",
  });

  return vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0];
}

describe("runCronIsolatedAgentTurn: subagent model resolution (#11461)", () => {
  beforeEach(() => {
    vi.mocked(runEmbeddedPiAgent).mockReset();
    vi.mocked(loadModelCatalog).mockResolvedValue([]);
    // The main model is what the router answers: its default chain names it.
    // (The legacy agents.defaults.model key is migrated once and then unread,
    // and there is no platform default model to fall back on.)
    setRoutingDbPathForTests(path.join(mkdtempSync(path.join(tmpdir(), "cron-submodel-routing-")), "routing.db"));
    flushRouterCaches();
    writeRoutingTable({ default: { models: [MAIN_MODEL_REF] } });
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    flushRouterCaches();
  });

  it.each([
    {
      name: "uses agents.defaults.subagents.model when set",
      cfgOverrides: {
        agents: {
          defaults: {
            model: MAIN_MODEL_REF,
            subagents: { model: "ollama/llama3.2:3b" },
          },
        },
      } satisfies Partial<PlayerOneConfig>,
      expectedProvider: "ollama",
      expectedModel: "llama3.2:3b",
    },
    {
      name: "falls back to main model when subagents.model is unset",
      cfgOverrides: undefined,
      expectedProvider: MAIN_MODEL.provider,
      expectedModel: MAIN_MODEL.id,
    },
    {
      name: "supports subagents.model with {primary} object format",
      cfgOverrides: {
        agents: {
          defaults: {
            model: MAIN_MODEL_REF,
            subagents: { model: { primary: "google/gemini-2.5-flash" } },
          },
        },
      } satisfies Partial<PlayerOneConfig>,
      expectedProvider: "google",
      expectedModel: "gemini-2.5-flash",
    },
  ])("$name", async ({ cfgOverrides, expectedProvider, expectedModel }) => {
    await withTempHome(async (home) => {
      const resolvedCfg =
        cfgOverrides === undefined
          ? undefined
          : ({
              agents: {
                defaults: {
                  ...cfgOverrides.agents?.defaults,
                  workspace: path.join(home, "player-one"),
                },
              },
            } satisfies Partial<PlayerOneConfig>);
      const call = await runSubagentModelCase({ home, cfgOverrides: resolvedCfg });
      expect(call?.provider).toBe(expectedProvider);
      expect(call?.model).toBe(expectedModel);
    });
  });

  it("explicit job model override takes precedence over subagents.model", async () => {
    await withTempHome(async (home) => {
      const call = await runSubagentModelCase({
        home,
        cfgOverrides: {
          agents: {
            defaults: {
              model: MAIN_MODEL_REF,
              workspace: path.join(home, "player-one"),
              subagents: { model: "ollama/llama3.2:3b" },
            },
          },
        },
        jobModelOverride: OPENAI_OVERRIDE_REF,
      });
      expect(call?.provider).toBe("openai");
      expect(call?.model).toBe(CURATED.openai[0].id);
    });
  });
});
