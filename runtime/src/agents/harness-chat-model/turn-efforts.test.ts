import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { type AgentHarnessRow, defaultAgentHarnessRow } from "../agent-harness/store.js";
import { DEFAULT_HARNESS_CHAT_MODELS_DEPS, type HarnessChatModelsDeps } from "./chat-models.js";
import { harnessTurnEffortLevels } from "./turn-efforts.js";

/**
 * The levels a harness turn may send for its model, which a stored effort meets as the turn's controls are applied
 * (security review of lane I, L-2): known levels, none for a harness that takes none, and nothing to check against
 * when they cannot be known, so nothing is dropped on a guess.
 */

const cfg = {} as PlayerOneConfig;
const KEY = "agent:robin:acp:4f1c";
const MODEL = "anthropic/model-a";

function meta(agent: string): SessionAcpMeta {
  return {
    backend: "arc",
    agent,
    runtimeSessionName: KEY,
    mode: "persistent",
    state: "idle",
    lastActivityAt: 1,
    runtimeOptions: { model: MODEL, backendExtras: { thought_level: "max" } },
  };
}

function deps(row: AgentHarnessRow | (() => AgentHarnessRow), over: Partial<HarnessChatModelsDeps> = {}) {
  return {
    row: typeof row === "function" ? row : () => row,
    endpointAccess: () => undefined,
    arcModels: vi.fn(async () => ({ provider: "anthropic", served: [{ id: "model-a", names: {} }] })),
    poolProviders: async () => ["anthropic"],
    routeModel: async () => MODEL,
    reported: async () => undefined,
    catalogueEfforts: () => ["low", "high"],
    ...over,
  } satisfies HarnessChatModelsDeps;
}

describe("the levels a harness turn may send", () => {
  it("are the levels the session's own model takes, the catalogue's its harness takes", async () => {
    const row = defaultAgentHarnessRow("robin", "claude");
    expect(await harnessTurnEffortLevels({ cfg, sessionKey: KEY, meta: meta("claude") }, deps(row))).toEqual([
      "low",
      "high",
    ]);
  });

  it("are none for a harness that takes no effort through Arc's endpoint", async () => {
    const row = defaultAgentHarnessRow("robin", "kimi");
    expect(await harnessTurnEffortLevels({ cfg, sessionKey: KEY, meta: meta("kimi") }, deps(row))).toEqual([]);
  });

  it("cannot be known when the list is unreadable, or when the levels are the model's own and no session listed them", async () => {
    const unreadable = deps(() => {
      throw new Error("database is locked");
    });
    expect(await harnessTurnEffortLevels({ cfg, sessionKey: KEY, meta: meta("claude") }, unreadable)).toBeUndefined();
    const opencode = defaultAgentHarnessRow("robin", "opencode");
    expect(
      await harnessTurnEffortLevels({ cfg, sessionKey: KEY, meta: meta("opencode") }, deps(opencode)),
    ).toBeUndefined();
  });

  it("returns Claude's real effort levels for an uncurated configured anthropic-messages provider so stored effort is kept", async () => {
    const ref = "1p-provider/claude-sonnet-5-5";
    const configuredCfg = {
      models: {
        providers: {
          "1p-provider": {
            api: "anthropic-messages",
            models: [{ id: "claude-sonnet-5-5" }],
          },
        },
      },
    } as unknown as PlayerOneConfig;
    const row = { ...defaultAgentHarnessRow("robin", "claude"), models: [ref], model: ref };
    const claudeMeta: SessionAcpMeta = {
      ...meta("claude"),
      runtimeOptions: { model: ref, backendExtras: { thought_level: "high" } },
    };
    const using = deps(row, {
      arcModels: vi.fn(async () => ({ provider: "1p-provider", served: [] })),
      poolProviders: async () => ["1p-provider"],
      routeModel: async () => ref,
      catalogueEfforts: DEFAULT_HARNESS_CHAT_MODELS_DEPS.catalogueEfforts,
    });
    expect(await harnessTurnEffortLevels({ cfg: configuredCfg, sessionKey: KEY, meta: claudeMeta }, using)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });
});
