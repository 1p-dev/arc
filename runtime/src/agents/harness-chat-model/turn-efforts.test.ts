import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { type AgentHarnessRow, defaultAgentHarnessRow } from "../agent-harness/store.js";
import type { HarnessChatModelsDeps } from "./chat-models.js";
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
  it("are the levels the session's own model takes, on Arc's account the catalogue's its harness takes", async () => {
    const row = { ...defaultAgentHarnessRow("robin", "claude"), account: "arc" as const };
    expect(await harnessTurnEffortLevels({ cfg, sessionKey: KEY, meta: meta("claude") }, deps(row))).toEqual([
      "low",
      "high",
    ]);
  });

  it("are none for a harness that takes no effort", async () => {
    const row = { ...defaultAgentHarnessRow("robin", "gemini"), account: "own" as const };
    expect(await harnessTurnEffortLevels({ cfg, sessionKey: KEY, meta: meta("gemini") }, deps(row))).toEqual([]);
  });

  it("cannot be known when the list is unreadable, or when the levels are the model's own and no session listed them", async () => {
    const unreadable = deps(() => {
      throw new Error("database is locked");
    });
    expect(await harnessTurnEffortLevels({ cfg, sessionKey: KEY, meta: meta("claude") }, unreadable)).toBeUndefined();
    const opencode = { ...defaultAgentHarnessRow("robin", "opencode"), account: "own" as const };
    expect(
      await harnessTurnEffortLevels({ cfg, sessionKey: KEY, meta: meta("opencode") }, deps(opencode)),
    ).toBeUndefined();
  });
});
