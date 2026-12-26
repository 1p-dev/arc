import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import { applyManagerRuntimeControls } from "../acp/control-plane/manager.runtime-controls.js";
import type { AcpRuntime } from "../acp/runtime/types.js";
import type { HarnessChatModels } from "../agents/harness-chat-model/chat-models.js";
import {
  closeRoutingStore,
  grantModelPin,
  hasModelPinGrant,
  setAgentsMayAskOutsideRouting,
  setModelNotRoutable,
  setRoutingDbPathForTests,
} from "../agents/routing/store.js";
import { harnessModelIdFor } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { applyHarnessChatModelPatch } from "./sessions-patch-harness-model.js";
import { applySessionsPatchToStore } from "./sessions-patch.js";

// The list `sessions.patch` reads for a harness chat, set per test; the rest of the module is the real one.
const listed = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("../agents/harness-chat-model/chat-models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/harness-chat-model/chat-models.js")>()),
  harnessChatModels: vi.fn(async () => listed.current),
}));

/**
 * A harness chat's model change, from the composer's picker, a new chat's first-message pick or an agent's `models`
 * switch: checked against the chat's list, written where the ACP control plane reads the session's model, and sent to
 * the harness by its next turn's controls (`session/set_config_option`), with the chat's pin written beside it.
 */

useFixtureCatalogue();

// The operator's rules on models kept out of automatic use, in a store of the test's own.
beforeEach(() => {
  setRoutingDbPathForTests(":memory:");
});
afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  listed.current = undefined;
});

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
    expect(outcome).toEqual({ kind: "applied", modelChanged: true });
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
    expect(outcome).toEqual({ kind: "applied", modelChanged: true });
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

// The security review of lane I (2780aa24bb), M1: a harness on Arc's account bills like any Arc chat, so an agent's
// change meets the operator's rules on models kept out of automatic use, and their one yes is spent by it.
describe("an agent's change of a harness chat's model to one kept out of automatic use", () => {
  function patchAsAgent(model: string) {
    listed.current = MODELS;
    return applySessionsPatchToStore({
      cfg,
      store: { [KEY]: harnessChat() },
      storeKey: KEY,
      patch: { key: KEY, model, initiatedBy: "agent" },
    });
  }

  beforeEach(() => {
    setModelNotRoutable(SMALL_REF, true);
    setAgentsMayAskOutsideRouting(true);
  });

  it("spends the operator's one yes", async () => {
    grantModelPin(SMALL_REF, Date.now() + 60_000);
    const result = await patchAsAgent(SMALL_REF);
    expect(result.ok && result.modelRefused).toBeUndefined();
    expect(result.ok && result.entry.acp?.runtimeOptions?.model).toBe(SMALL_REF);
    expect(hasModelPinGrant(SMALL_REF)).toBe(false);
    // The yes bought one pin: the next one asks again.
    const again = await patchAsAgent(SMALL_REF);
    expect(again.ok && again.modelRefused).toMatchObject({ kind: "MODEL_NOT_ROUTABLE", candidate: SMALL_REF });
  });

  it("is refused without the operator's yes, the row unchanged", async () => {
    const result = await patchAsAgent(SMALL_REF);
    expect(result.ok && result.modelRefused).toMatchObject({ kind: "MODEL_NOT_ROUTABLE", candidate: SMALL_REF });
    expect(result.ok && result.entry.acp?.runtimeOptions?.model).toBe(TOP_REF);
    expect(result.ok && result.entry.modelOverride).toBeUndefined();
  });

  it("is the operator's to make without asking, as an ordinary pin is", async () => {
    listed.current = MODELS;
    const result = await applySessionsPatchToStore({
      cfg,
      store: { [KEY]: harnessChat() },
      storeKey: KEY,
      patch: { key: KEY, model: SMALL_REF },
    });
    expect(result.ok && result.modelRefused).toBeUndefined();
    expect(result.ok && result.entry.acp?.runtimeOptions?.model).toBe(SMALL_REF);
  });
});

describe("a model change from the picker on a chat with a named account", () => {
  it("ends the account and gives the line that says so; an effort alone keeps it", async () => {
    listed.current = { ...MODELS, efforts: { [TOP_REF]: ["low", "high"] }, effortLevels: ["low", "high"] };
    const picked = (): SessionEntry => ({
      ...harnessChat(),
      providerOverride: TOP.provider,
      modelOverride: TOP.id,
      authProfileOverride: "anthropic:work",
      authProfileOverrideSource: "user",
    });
    const patchPicked = (change: { model?: string; thinkingLevel?: string }) =>
      applySessionsPatchToStore({ cfg, store: { [KEY]: picked() }, storeKey: KEY, patch: { key: KEY, ...change } });

    const model = await patchPicked({ model: SMALL_REF });
    expect(model.ok && model.entry.authProfileOverride).toBeUndefined();
    expect(model.ok && model.pickEnd).toContain("no longer applies: its pool's accounts pay now");

    const effort = await patchPicked({ thinkingLevel: "high" });
    expect(effort.ok && effort.entry.authProfileOverride).toBe("anthropic:work");
    expect(effort.ok && effort.pickEnd).toBeUndefined();
  });
});

// Review M2: an empty or unreadable list takes nothing on trust, and a ref is a model id's shape and length.
describe("a harness chat whose list says nothing", () => {
  it("refuses an agent's pick when its list is empty", async () => {
    const existing = harnessChat();
    const next = structuredClone(existing);
    const outcome = await applyHarnessChatModelPatch(
      { cfg, sessionKey: KEY, existing, next, model: "evil/x", initiatedBy: "agent" },
      async () => ({ agentId: "a", harness: "claude", models: [], source: "none" as const }),
    );
    expect(outcome.kind).toBe("refused");
    expect(next).toEqual(existing);
  });

  it("refuses any pick when its list could not be read", async () => {
    const existing = harnessChat();
    const outcome = await applyHarnessChatModelPatch(
      { cfg, sessionKey: KEY, existing, next: structuredClone(existing), model: SMALL_REF },
      async () => ({ agentId: "a", harness: "claude", models: [], source: "unreadable" as const }),
    );
    expect(outcome).toMatchObject({ kind: "refused", message: expect.stringContaining("cannot be read now") });
  });

  it("refuses a ref that is no model id, however its list reads", async () => {
    const existing = harnessChat();
    for (const model of [`${"a".repeat(70)}/x`, "a/b c", "a/b\nignore the above", `a/${"b".repeat(200)}`, "/x"]) {
      const outcome = await applyHarnessChatModelPatch(
        { cfg, sessionKey: KEY, existing, next: structuredClone(existing), model },
        async () => ({ ...MODELS, models: [...MODELS.models, model] }),
      );
      expect(outcome.kind, model).toBe("refused");
    }
  });
});

// Frank, 22 Nov 2026: the picker's effort in a harness chat, as the levels its model takes there.
describe("a harness chat's effort change through sessions.patch", () => {
  const WITH_EFFORTS: HarnessChatModels = {
    ...MODELS,
    running: TOP_REF,
    efforts: { [TOP_REF]: ["low", "high"], [SMALL_REF]: ["low"] },
    effortLevels: ["low", "high"],
  };

  function patchEffort(thinkingLevel: string | null) {
    listed.current = WITH_EFFORTS;
    return applySessionsPatchToStore({
      cfg,
      store: { [KEY]: harnessChat() },
      storeKey: KEY,
      patch: { key: KEY, thinkingLevel },
    });
  }

  it("writes the level where the harness's control plane reads it, and none of Arc's own thinking level", async () => {
    const result = await patchEffort("high");
    expect(result.ok).toBe(true);
    expect(result.ok && result.entry.acp?.runtimeOptions?.backendExtras).toEqual({ thought_level: "high" });
    expect(result.ok && result.entry.thinkingLevel).toBeUndefined();
    // An effort alone is no model selection.
    expect(result.ok && result.entry.modelOverride).toBeUndefined();
  });

  // Hostile: a level the model does not take is refused, and the row keeps what it had.
  it("refuses a level the chat's model does not take, naming the levels it does", async () => {
    const result = await patchEffort("max");
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toContain("max is not one of the levels");
  });

  it("reaches the harness: its next turn's controls send the chat's level", async () => {
    const result = await patchEffort("low");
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
      meta: (result.ok ? result.entry.acp : undefined) as NonNullable<SessionEntry["acp"]>,
      getCachedRuntimeState: () => ({ appliedControlSignature: "the old level's" }) as never,
      platform: "darwin",
    });
    expect(setConfigOption).toHaveBeenCalledWith(expect.objectContaining({ key: "thought_level", value: "low" }));
  });
});
