import { describe, expect, it, vi } from "vitest";
import { CLAUDE_HARNESS, HARNESS_EFFORT_CATEGORY } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { harnessNextTurn } from "./next-turn.js";

/** What a harness chat's next turn runs at, as the answer to a change of its model or effort says it. */

const cfg = {} as PlayerOneConfig;
const KEY = "agent:claude:acp:next-turn";

function meta(runtimeOptions?: SessionAcpMeta["runtimeOptions"]): SessionAcpMeta {
  return {
    backend: "arc",
    agent: CLAUDE_HARNESS.id,
    runtimeSessionName: KEY,
    mode: "persistent",
    state: "running",
    lastActivityAt: 1,
    ...(runtimeOptions ? { runtimeOptions } : {}),
  };
}

const effort = (level: string) => ({ backendExtras: { [HARNESS_EFFORT_CATEGORY]: level } });
const reports = (model: string, level?: string) =>
  vi.fn(async () => ({ provider: "anthropic", model, ...(level ? { effort: level } : {}) }));

describe("harnessNextTurn", () => {
  it("names the running model beside an effort that was just set", async () => {
    expect(
      await harnessNextTurn({ cfg, sessionKey: KEY, meta: meta(effort("low")) }, reports("model-a", "high")),
    ).toEqual({ provider: "anthropic", model: "model-a", effort: "low" });
  });

  it("names what was set over what runs now, and asks the session nothing when both were set", async () => {
    const read = reports("model-a", "high");
    expect(
      await harnessNextTurn(
        { cfg, sessionKey: KEY, meta: meta({ model: "anthropic/model-b", ...effort("low") }) },
        read,
      ),
    ).toEqual({ provider: "anthropic", model: "model-b", effort: "low" });
    expect(read).not.toHaveBeenCalled();
  });

  it("does not give a new model the level the old one runs at", async () => {
    expect(
      await harnessNextTurn(
        { cfg, sessionKey: KEY, meta: meta({ model: "anthropic/model-b" }) },
        reports("model-a", "high"),
      ),
    ).toEqual({ provider: "anthropic", model: "model-b" });
  });

  it("leaves out what nobody knows", async () => {
    expect(
      await harnessNextTurn(
        { cfg, sessionKey: KEY, meta: meta() },
        vi.fn(async () => undefined),
      ),
    ).toEqual({});
  });
});
