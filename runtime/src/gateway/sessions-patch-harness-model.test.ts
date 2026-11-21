import { describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import { applyManagerRuntimeControls } from "../acp/control-plane/manager.runtime-controls.js";
import type { AcpRuntime } from "../acp/runtime/types.js";
import type { HarnessChatModels } from "../agents/harness-chat-model/chat-models.js";
import { harnessModelIdFor } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { applyHarnessChatModelPatch } from "./sessions-patch-harness-model.js";

/**
 * A harness chat's model change, from the composer's picker, a new chat's first-message pick or an agent's `models`
 * switch: checked against the chat's list, written where the ACP control plane reads the session's model, and sent to
 * the harness by its next turn's controls (`session/set_config_option`), with the chat's pin written beside it.
 */

useFixtureCatalogue();

const cfg = {} as PlayerOneConfig;
const KEY = "agent:robin:acp:4f1c";
// Two fixture rows Claude Code has names for, as the real Anthropic rows have.
const TOP = fixtureModel("named-flagship");
const SMALL = fixtureModel("named-small");
const TOP_REF = TOP.ref;
const SMALL_REF = SMALL.ref;

const MODELS: HarnessChatModels = {
  agentId: "robin",
  harness: "claude",
  models: [TOP_REF, SMALL_REF],
  source: "arc",
  agentDefault: TOP_REF,
};

function harnessChat(acp: Partial<NonNullable<SessionEntry["acp"]>> = {}): SessionEntry {
  return {
    sessionId: "s",
    updatedAt: 1,
    acp: {
      backend: "arc",
      agent: "claude",
      runtimeSessionName: KEY,
      mode: "persistent",
      state: "idle",
      lastActivityAt: 1,
      runtimeOptions: { model: TOP_REF, cwd: "/home/robin" },
      ...acp,
    },
  } as SessionEntry;
}

async function patch(model: string | null, existing: SessionEntry | undefined = harnessChat(), models = MODELS) {
  const next = existing ? structuredClone(existing) : ({ sessionId: "s", updatedAt: 1 } as SessionEntry);
  const readModels = vi.fn(async () => models);
  const outcome = await applyHarnessChatModelPatch({ cfg, sessionKey: KEY, existing, next, model }, readModels);
  return { outcome, next, readModels };
}

describe("a harness chat's model change", () => {
  it("sets the session's model where its control plane reads it, and the chat's pin beside it", async () => {
    const { outcome, next } = await patch(SMALL_REF);
    expect(outcome).toEqual({ kind: "applied" });
    expect(next.acp?.runtimeOptions).toEqual({ model: SMALL_REF, cwd: "/home/robin" });
    expect(next).toMatchObject({ providerOverride: SMALL.provider, modelOverride: SMALL.id });
  });

  it("reaches the harness: its next turn's controls send it the new model", async () => {
    const { next } = await patch(SMALL_REF);
    const setConfigOption = vi.fn(async () => {});
    const runtime = {
      getCapabilities: vi.fn(async () => ({ controls: ["session/set_mode", "session/set_config_option"] })),
      setMode: vi.fn(async () => {}),
      setConfigOption,
    } as unknown as AcpRuntime;
    await applyManagerRuntimeControls({
      cfg,
      sessionKey: KEY,
      runtime,
      handle: { sessionKey: KEY, backend: "arc", runtimeSessionName: KEY },
      meta: next.acp as NonNullable<SessionEntry["acp"]>,
      // The controls it last applied were for the old model, so the change is sent.
      getCachedRuntimeState: () => ({ appliedControlSignature: "the old model's" }) as never,
      platform: "darwin",
    });
    expect(setConfigOption).toHaveBeenCalledWith(
      expect.objectContaining({ key: "model", value: harnessModelIdFor("claude", SMALL_REF) }),
    );
  });

  it("puts the session back on the agent's default model when the chat's own is cleared", async () => {
    const { outcome, next } = await patch(null, {
      ...harnessChat({ runtimeOptions: { model: SMALL_REF } }),
      providerOverride: SMALL.provider,
      modelOverride: SMALL.id,
    });
    expect(outcome).toEqual({ kind: "applied" });
    expect(next.acp?.runtimeOptions).toEqual({ model: TOP_REF });
    expect(next.providerOverride).toBeUndefined();
    expect(next.modelOverride).toBeUndefined();
  });

  it("clears the session's model when the agent has no default of its own, so its harness's route serves it", async () => {
    const { next } = await patch(null, harnessChat({ runtimeOptions: { model: SMALL_REF } }), {
      ...MODELS,
      agentDefault: undefined,
    });
    expect(next.acp?.runtimeOptions).toBeUndefined();
  });

  // Hostile: a model outside the list (another provider's, one the account cannot serve) never reaches the session.
  it("is refused for a model outside the chat's list, and writes nothing", async () => {
    const existing = harnessChat();
    const other = fixtureModel("api-flagship").ref;
    const { outcome, next } = await patch(other, existing);
    expect(outcome).toMatchObject({ kind: "refused", message: expect.stringContaining(other) });
    expect(next).toEqual(existing);
  });

  it("stamps an agent's switch as the agent's", async () => {
    const existing = harnessChat();
    const next = structuredClone(existing);
    await applyHarnessChatModelPatch(
      { cfg, sessionKey: KEY, existing, next, model: SMALL_REF, initiatedBy: "agent" },
      async () => MODELS,
    );
    expect(next.modelInitiatedBy).toBe("agent");
  });

  it("leaves a chat Arc runs to the ordinary model arm", async () => {
    const ordinary = { sessionId: "s", updatedAt: 1 } as SessionEntry;
    const { outcome, readModels } = await patch(SMALL_REF, ordinary);
    expect(outcome).toEqual({ kind: "not-harness" });
    expect(readModels).not.toHaveBeenCalled();
    // A session with ACP metadata whose agent runs on no harness the runtime knows.
    const existing = harnessChat();
    const next = structuredClone(existing);
    expect(
      await applyHarnessChatModelPatch(
        { cfg, sessionKey: KEY, existing, next, model: SMALL_REF },
        async () => undefined,
      ),
    ).toEqual({ kind: "not-harness" });
    expect(next).toEqual(existing);
  });
});
