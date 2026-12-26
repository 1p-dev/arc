import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import {
  forgetOwnOfferedModelsForTest,
  rememberOwnOfferedModels,
} from "../../agents/harness-chat-model/own-offered-models.js";
import type { HarnessRoute } from "../../agents/harness-model.js";
import { recordRemovedAccounts } from "../../agents/routing/removed-accounts.js";
import { setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import type { AcpRuntime, AcpRuntimeStatus } from "../runtime/types.js";
import type { SessionAcpMeta } from "./manager.types.js";

// old tracker #852: before a turn sends the harness a model, the agent's
// advertised list (the runtime's status) decides whether it is sent. The route
// is stubbed so a catalogue default can name a fixture row; the choice itself
// (chooseHarnessModel) runs for real on the fixture catalogue.

const route = vi.hoisted(() => ({ next: undefined as HarnessRoute | undefined }));

vi.mock("../../agents/harness-model.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveHarnessRoute: () => route.next,
}));

const {
  applyManagerRuntimeControls,
  chooseSessionHarnessModel,
  verifyHarnessModelAccountNotRemoved,
  verifyOwnSignInPinnedModel,
} = await import("./manager.runtime-controls.js");

type StatusReply = AcpRuntimeStatus | Error | "no-status";

function createRuntime(status: StatusReply) {
  const setConfigOption = vi.fn(async (_input: { key: string; value: string }) => {});
  const getStatus = vi.fn(async (): Promise<AcpRuntimeStatus> => {
    if (status instanceof Error) {
      throw status;
    }
    return status === "no-status" ? {} : status;
  });
  const runtime = {
    ensureSession: vi.fn(),
    runTurn: vi.fn(),
    cancel: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    getCapabilities: vi.fn(async () => ({
      controls: ["session/set_mode", "session/set_config_option", "session/status"] as Array<
        "session/set_mode" | "session/set_config_option" | "session/status"
      >,
    })),
    setMode: vi.fn(async () => {}),
    setConfigOption,
    ...(status === "no-status" ? {} : { getStatus }),
  } as unknown as AcpRuntime;
  return { runtime, setConfigOption, getStatus };
}

function meta(agent: string, overrides: Partial<SessionAcpMeta> = {}): SessionAcpMeta {
  return {
    backend: "acpx",
    agent,
    runtimeSessionName: "runtime-1",
    mode: "persistent",
    state: "idle",
    lastActivityAt: Date.now(),
    ...overrides,
  };
}

const cfg = {} as PlayerOneConfig;
const handle = {
  sessionKey: "agent:codex:acp:s1",
  backend: "acpx",
  runtimeSessionName: "runtime-1",
};

async function apply(agent: string, status: StatusReply, overrides: Partial<SessionAcpMeta> = {}) {
  const created = createRuntime(status);
  const result = await applyManagerRuntimeControls({
    cfg,
    sessionKey: handle.sessionKey,
    runtime: created.runtime,
    handle,
    meta: meta(agent, overrides),
    getCachedRuntimeState: () => null,
    platform: "darwin",
  });
  const sentModel = created.setConfigOption.mock.calls.map(([input]) => input).find((input) => input.key === "model");
  return { ...created, result, sentModel: sentModel?.value };
}

describe("applyManagerRuntimeControls picks the model from what the agent advertises", () => {
  useFixtureCatalogue();

  const top = () => fixtureModel("l17-top");
  const mid = () => fixtureModel("l17-mid");

  beforeEach(() => {
    route.next = undefined;
  });

  it("sends the catalogue default when the agent offers it, with no notice", async () => {
    route.next = { model: top().ref, source: "catalogue" };
    const { sentModel, result } = await apply("codex", { availableModels: [top().id, mid().id] });
    expect(sentModel).toBe(top().id);
    expect(result.modelNotice).toBeUndefined();
  });

  it("sends the newest catalogue row the agent offers when it lacks the default, and returns the notice", async () => {
    route.next = { model: top().ref, source: "catalogue" };
    const { sentModel, result } = await apply("codex", {
      availableModels: [mid().id],
      currentModel: mid().id,
    });
    expect(sentModel).toBe(mid().id);
    expect(result.modelNotice).toBe(`The codex agent doesn't offer ${top().id}; used ${mid().id}.`);
  });

  it("sends no model for a harness rule's pin the agent lacks, and says so", async () => {
    route.next = { model: top().ref, source: "rule" };
    const { sentModel, setConfigOption, result } = await apply("codex", {
      availableModels: [mid().id],
      currentModel: mid().id,
    });
    expect(sentModel).toBeUndefined();
    // The other controls still go: the effort key is sent as before.
    expect(setConfigOption).toHaveBeenCalledWith(expect.objectContaining({ key: "thought_level" }));
    expect(result.modelNotice).toBe(
      `The codex agent doesn't offer ${top().id}, the model pinned for it; used its own default, ${mid().id}.`,
    );
  });

  it("treats a model picked for the session as a pin, and one it only started with as its agent's default", async () => {
    const status = { availableModels: [top().id], currentModel: top().id };
    const runtimeOptions = { model: mid().ref };
    const picked = await apply("codex", status, { runtimeOptions, modelPinned: true });
    expect(picked.sentModel).toBeUndefined();
    expect(picked.result.modelNotice).toContain("the model pinned for it");
    const started = await apply("codex", status, { runtimeOptions });
    expect(started.sentModel).toBeUndefined();
    expect(started.result.modelNotice).toContain("this agent's default model");
  });

  it("keeps today's behaviour when the status names no models", async () => {
    route.next = { model: top().ref, source: "catalogue" };
    const { sentModel, result } = await apply("codex", { summary: "status=alive" });
    expect(sentModel).toBe(top().id);
    expect(result.modelNotice).toBeUndefined();
  });

  it("keeps today's behaviour when the runtime has no status", async () => {
    route.next = { model: top().ref, source: "catalogue" };
    const { sentModel } = await apply("codex", "no-status");
    expect(sentModel).toBe(top().id);
  });

  it("keeps today's behaviour when the status read fails", async () => {
    route.next = { model: top().ref, source: "catalogue" };
    const { sentModel } = await apply("codex", new Error("acpx exited with code 1"));
    expect(sentModel).toBe(top().id);
  });

  it("matches a harness-named row for claude", async () => {
    route.next = { model: top().ref, source: "catalogue" };
    const midName = mid().row.harnessNames?.claude;
    const { sentModel, result } = await apply("claude", { availableModels: [midName ?? ""] });
    expect(sentModel).toBe(midName);
    expect(result.modelNotice).toContain(`used ${midName}`);
  });

  it("reads no status when the controls were already applied for this ask", async () => {
    route.next = { model: top().ref, source: "catalogue" };
    const first = createRuntime({ availableModels: [mid().id] });
    const cached = { appliedControlSignature: undefined as string | undefined } as Record<string, unknown>;
    const run = async (created: ReturnType<typeof createRuntime>) =>
      await applyManagerRuntimeControls({
        cfg,
        sessionKey: handle.sessionKey,
        runtime: created.runtime,
        handle,
        meta: meta("codex"),
        getCachedRuntimeState: () => cached as never,
        platform: "darwin",
      });
    await run(first);
    const second = createRuntime({ availableModels: [mid().id] });
    const again = await run(second);
    expect(first.getStatus).toHaveBeenCalledTimes(1);
    expect(second.getStatus).not.toHaveBeenCalled();
    expect(again.modelNotice).toBeUndefined();
  });
});

describe("chooseSessionHarnessModel, the spawn's read of the same choice", () => {
  useFixtureCatalogue();

  beforeEach(() => {
    route.next = undefined;
  });

  it("returns the notice the first turn will act on", async () => {
    const top = fixtureModel("l17-top");
    const mid = fixtureModel("l17-mid");
    route.next = { model: top.ref, source: "catalogue" };
    const { runtime } = createRuntime({ availableModels: [mid.id] });
    const choice = await chooseSessionHarnessModel({ cfg, runtime, handle, meta: meta("codex") });
    expect(choice?.model).toBe(mid.id);
    expect(choice?.notice).toBe(`The codex agent doesn't offer ${top.id}; used ${mid.id}.`);
  });

  it("is undefined when the harness is asked for no model", async () => {
    const { runtime } = createRuntime({ availableModels: ["anything"] });
    expect(await chooseSessionHarnessModel({ cfg, runtime, handle, meta: meta("gemini") })).toBeUndefined();
  });

  it("is undefined when the runtime has no status to read", async () => {
    route.next = { model: fixtureModel("l17-top").ref, source: "catalogue" };
    const { runtime } = createRuntime("no-status");
    expect(await chooseSessionHarnessModel({ cfg, runtime, handle, meta: meta("codex") })).toBeUndefined();
  });
});

describe("the notice is worded by how the backend launches the agent (old tracker #852 follow-up)", () => {
  useFixtureCatalogue();

  beforeEach(() => {
    route.next = undefined;
  });

  async function applyWith(describeAgent: AcpRuntime["describeAgent"], availableModels: string[]) {
    const created = createRuntime({ availableModels });
    const runtime = { ...created.runtime, describeAgent } as AcpRuntime;
    const result = await applyManagerRuntimeControls({
      cfg,
      sessionKey: handle.sessionKey,
      runtime,
      handle: { ...handle, cwd: "/workspace/l17" },
      meta: meta("codex"),
      getCachedRuntimeState: () => null,
      platform: "darwin",
    });
    return result;
  }

  it("names Arc's bundled adapter when the backend runs one", async () => {
    const top = fixtureModel("l17-top");
    route.next = { model: top.ref, source: "catalogue" };
    const describeAgent = vi.fn(async () => ({
      kind: "bundled" as const,
      package: "@player-one-fixture/l17-adapter",
    }));
    const result = await applyWith(describeAgent, ["some-cli-only-model"]);
    expect(describeAgent).toHaveBeenCalledWith({ agent: "codex", cwd: "/workspace/l17" });
    expect(result.modelNotice).toBe(
      `Arc's bundled codex adapter (@player-one-fixture/l17-adapter) doesn't offer ${top.id}; used its own default.`,
    );
  });

  it("asks nothing when there is no notice to word", async () => {
    const top = fixtureModel("l17-top");
    route.next = { model: top.ref, source: "catalogue" };
    const describeAgent = vi.fn(async () => undefined);
    await applyWith(describeAgent, [top.id]);
    expect(describeAgent).not.toHaveBeenCalled();
  });

  it("keeps the neutral wording when the backend cannot say", async () => {
    const top = fixtureModel("l17-top");
    route.next = { model: top.ref, source: "catalogue" };
    const describeAgent = vi.fn(async () => {
      throw new Error("acpx status failed");
    });
    const result = await applyWith(describeAgent, ["some-cli-only-model"]);
    expect(result.modelNotice).toBe(`The codex agent doesn't offer ${top.id}; used its own default.`);
  });
});

describe("the model the agent reports as current (old tracker #852 follow-up)", () => {
  useFixtureCatalogue();

  beforeEach(() => {
    route.next = undefined;
  });

  /** A runtime whose successive status reads answer from `statuses`, the last repeating. */
  function runtimeWithStatuses(statuses: AcpRuntimeStatus[], refuseModel = false) {
    const created = createRuntime("no-status");
    let reads = 0;
    const getStatus = vi.fn(async () => statuses[Math.min(reads++, statuses.length - 1)] ?? {});
    if (refuseModel) {
      created.setConfigOption.mockImplementation(async (input: { key: string; value: string }) => {
        if (input.key === "model") {
          throw new Error("Invalid value for config option model");
        }
      });
    }
    return { ...created, runtime: { ...created.runtime, getStatus } as AcpRuntime, getStatus };
  }

  async function run(created: ReturnType<typeof runtimeWithStatuses>) {
    return await applyManagerRuntimeControls({
      cfg,
      sessionKey: handle.sessionKey,
      runtime: created.runtime,
      handle,
      meta: meta("codex"),
      getCachedRuntimeState: () => null,
      platform: "darwin",
    });
  }

  it("is the agent's own default, with no second read, when no model is sent", async () => {
    route.next = { model: fixtureModel("l17-top").ref, source: "rule" };
    const created = runtimeWithStatuses([{ availableModels: ["cli-model-a"], currentModel: "cli-model-a" }]);
    const result = await run(created);
    expect(result.currentModel).toBe("cli-model-a");
    expect(created.getStatus).toHaveBeenCalledTimes(1);
  });

  it("is what the agent reports after the model is sent, read once more", async () => {
    const top = fixtureModel("l17-top");
    route.next = { model: top.ref, source: "catalogue" };
    const created = runtimeWithStatuses([
      { availableModels: [top.id, "cli-model-a"], currentModel: "cli-model-a" },
      { availableModels: [top.id, "cli-model-a"], currentModel: top.id },
    ]);
    const result = await run(created);
    expect(result.currentModel).toBe(top.id);
    expect(created.getStatus).toHaveBeenCalledTimes(2);
  });

  it("is what the agent states after it refuses the model sent, since that may have reopened its session", async () => {
    const top = fixtureModel("l17-top");
    route.next = { model: top.ref, source: "catalogue" };
    const created = runtimeWithStatuses(
      [
        { availableModels: [top.id], currentModel: "cli-model-a" },
        { availableModels: [top.id], currentModel: "cli-model-b" },
      ],
      true,
    );
    const result = await run(created);
    expect(result.currentModel).toBe("cli-model-b");
    expect(result.modelNotice).toBe(`The codex agent couldn't be set to ${top.id}; used its own default, cli-model-b.`);
    expect(created.getStatus).toHaveBeenCalledTimes(2);
  });

  it("fails the turn, with no line about a model, when the session never opened", async () => {
    // Claude Code with no effort set: the model is the only control sent, so nothing after it would fail the turn.
    const created = createRuntime({ summary: "status=idle" });
    created.setConfigOption.mockRejectedValue(
      new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "The harness could not be started."),
    );
    const cached = {} as { appliedControlSignature?: string };
    await expect(
      applyManagerRuntimeControls({
        cfg,
        sessionKey: "agent:claude:acp:s-open",
        runtime: created.runtime,
        handle: { ...handle, sessionKey: "agent:claude:acp:s-open" },
        meta: meta("claude", { runtimeOptions: { model: fixtureModel("l17-top").ref } }),
        getCachedRuntimeState: () => cached as never,
        platform: "darwin",
      }),
    ).rejects.toMatchObject({ code: "ACP_SESSION_INIT_FAILED", message: "The harness could not be started." });
    expect(created.setConfigOption).toHaveBeenCalledTimes(1);
    // The next turn sends it again.
    expect(cached.appliedControlSignature).toBeUndefined();
  });

  it("is absent, with no second read, when the agent names no current model", async () => {
    route.next = { model: fixtureModel("l17-top").ref, source: "catalogue" };
    const created = runtimeWithStatuses([{ summary: "status=alive" }]);
    const result = await run(created);
    expect(result.currentModel).toBeUndefined();
    expect(created.getStatus).toHaveBeenCalledTimes(1);
  });
});

// T-1214: own-sign-in harness (Antigravity CLI) explicit model pin checks live models early, re-reads once if a list
// looks partial, and refuses clearly instead of silently falling back to the harness default. Unpinned starts stay lazy.
describe("own-sign-in harness explicit model pin verification (T-1214)", () => {
  const agyHandle = {
    sessionKey: "agent:agy-local:acp:s-agy",
    backend: "arc",
    runtimeSessionName: "runtime-agy",
  };

  function agyMeta(overrides: Partial<SessionAcpMeta> = {}): SessionAcpMeta {
    return {
      backend: "arc",
      agent: "antigravity",
      runtimeSessionName: "runtime-agy",
      mode: "persistent",
      state: "idle",
      lastActivityAt: Date.now(),
      ...overrides,
    };
  }

  function agyRuntime(params: {
    liveLists?: Array<{ availableModels: string[]; currentModel?: string }>;
    rejectSetModel?: boolean;
  }) {
    const created = createRuntime("no-status");
    let readIndex = 0;
    const lists = params.liveLists;
    const readLiveModels = lists ? vi.fn(async () => lists[Math.min(readIndex++, lists.length - 1)]) : undefined;
    if (params.rejectSetModel) {
      created.setConfigOption.mockImplementation(async (input: { key: string; value: string }) => {
        if (input.key === "model") {
          throw new Error("Unknown model ID");
        }
      });
    }
    const runtime = {
      ...created.runtime,
      ...(readLiveModels ? { readLiveModels } : {}),
    } as AcpRuntime;
    return { ...created, runtime, readLiveModels };
  }

  beforeEach(() => {
    route.next = undefined;
    forgetOwnOfferedModelsForTest();
  });

  it("keeps unpinned own-sign-in starts lazy (does not call readLiveModels)", async () => {
    const { runtime, readLiveModels, setConfigOption } = agyRuntime({
      liveLists: [{ availableModels: ["gemini-4-neon"], currentModel: "gemini-4-neon" }],
    });
    await applyManagerRuntimeControls({
      cfg,
      sessionKey: agyHandle.sessionKey,
      runtime,
      handle: agyHandle,
      meta: agyMeta(),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });
    expect(readLiveModels).not.toHaveBeenCalled();
    expect(setConfigOption).toHaveBeenCalledWith(expect.objectContaining({ key: "thought_level", value: "high" }));
  });

  it("keeps unpinned row-default and operator-rule starts on soft fallback rather than refusing (F1)", async () => {
    // 1. Agent row default seeded into runtimeOptions.model without modelPinned stays lazy and falls back softly.
    const rowDefault = createRuntime({
      availableModels: ["gemini-4-neon"],
      currentModel: "gemini-4-neon",
    });
    const rowReadLive = vi.fn(async () => ({
      availableModels: ["gemini-4-neon"],
      currentModel: "gemini-4-neon",
    }));
    const rowRes = await applyManagerRuntimeControls({
      cfg,
      sessionKey: agyHandle.sessionKey,
      runtime: { ...rowDefault.runtime, readLiveModels: rowReadLive } as AcpRuntime,
      handle: agyHandle,
      meta: agyMeta({ runtimeOptions: { model: "antigravity/claude-opus-5-5" } }),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });
    expect(rowReadLive).not.toHaveBeenCalled();
    expect(rowRes.modelNotice).toContain("doesn't offer Claude Opus 5.5");
    expect(rowRes.currentModel).toBe("gemini-4-neon");

    // 2. Operator rule route (routed.source === "rule", no meta.modelPinned) stays consistent on setConfigOption rejection.
    route.next = { model: "antigravity/claude-opus-5-5", source: "rule" };
    const ruled = agyRuntime({ rejectSetModel: true });
    const ruleRes = await applyManagerRuntimeControls({
      cfg,
      sessionKey: agyHandle.sessionKey,
      runtime: ruled.runtime,
      handle: agyHandle,
      meta: agyMeta(),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });
    expect(ruled.readLiveModels).toBeUndefined();
    expect(ruleRes.modelNotice).toBe(
      "Antigravity CLI couldn't be set to Claude Opus 5.5, the model pinned for it; used its own default.",
    );
  });

  it("says which model runs when the agent's default is refused on a session that opens as it is sent", async () => {
    // A first turn: no list and no current model are stated until the first control opens the session.
    const created = createRuntime("no-status");
    let open = false;
    created.setConfigOption.mockImplementation(async (input: { key: string; value: string }) => {
      open = true;
      if (input.key === "model") {
        throw new AcpRuntimeError("ACP_BACKEND_UNSUPPORTED_CONTROL", "Unknown model ID: claude-opus-5-6");
      }
    });
    const getStatus = vi.fn(async () =>
      open ? { availableModels: ["gemini-4-neon", "claude-opus-5-5"], currentModel: "gemini-4-neon" } : {},
    );
    const result = await applyManagerRuntimeControls({
      cfg,
      sessionKey: agyHandle.sessionKey,
      runtime: { ...created.runtime, getStatus } as AcpRuntime,
      handle: agyHandle,
      meta: agyMeta({ runtimeOptions: { model: "anthropic/claude-opus-5-6" } }),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });
    expect(created.setConfigOption).toHaveBeenCalledWith(
      expect.objectContaining({ key: "model", value: "claude-opus-5-6" }),
    );
    expect(result.currentModel).toBe("gemini-4-neon");
    expect(result.modelNotice).toMatch(
      /^Antigravity CLI's signed-in account doesn't offer .+, this agent's default model; used its own default, Gemini 4 Neon\.$/,
    );
  });

  it("opens early for an explicit pin and sends it when the signed-in account offers it", async () => {
    const { runtime, readLiveModels, setConfigOption } = agyRuntime({
      liveLists: [{ availableModels: ["gemini-4-neon", "claude-opus-5-5"], currentModel: "gemini-4-neon" }],
    });
    await applyManagerRuntimeControls({
      cfg,
      sessionKey: agyHandle.sessionKey,
      runtime,
      handle: agyHandle,
      meta: agyMeta({
        modelPinned: true,
        runtimeOptions: {
          model: "antigravity/claude-opus-5-5",
          backendExtras: { thought_level: "high" },
        },
      }),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });
    expect(readLiveModels).toHaveBeenCalledTimes(1);
    expect(readLiveModels).toHaveBeenCalledWith({ handle: agyHandle });
    expect(setConfigOption).toHaveBeenCalledWith(expect.objectContaining({ key: "model", value: "claude-opus-5-5" }));
    expect(setConfigOption).toHaveBeenCalledWith(expect.objectContaining({ key: "thought_level", value: "high" }));
  });

  it("re-reads once on a transient partial list and proceeds when the second read includes the pin", async () => {
    const { runtime, readLiveModels, setConfigOption } = agyRuntime({
      liveLists: [
        { availableModels: ["gemini-4-neon", "gemini-4-carbon"], currentModel: "gemini-4-neon" },
        {
          availableModels: ["gemini-4-neon", "gemini-4-carbon", "claude-opus-5-5"],
          currentModel: "gemini-4-neon",
        },
      ],
    });
    await applyManagerRuntimeControls({
      cfg,
      sessionKey: agyHandle.sessionKey,
      runtime,
      handle: agyHandle,
      meta: agyMeta({
        modelPinned: true,
        runtimeOptions: { model: "antigravity/claude-opus-5-5" },
      }),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });
    expect(readLiveModels).toHaveBeenCalledTimes(2);
    expect(readLiveModels).toHaveBeenNthCalledWith(1, { handle: agyHandle });
    expect(readLiveModels).toHaveBeenNthCalledWith(2, { handle: agyHandle, refresh: true });
    expect(setConfigOption).toHaveBeenCalledWith(expect.objectContaining({ key: "model", value: "claude-opus-5-5" }));
  });

  it("refuses clearly naming the pinned model and offered models when still absent after one re-read (never falls back)", async () => {
    const { runtime, readLiveModels, setConfigOption } = agyRuntime({
      liveLists: [
        { availableModels: ["gemini-4-neon", "gemini-4-carbon"], currentModel: "gemini-4-neon" },
        { availableModels: ["gemini-4-neon", "gemini-4-carbon"], currentModel: "gemini-4-neon" },
      ],
    });
    const promise = applyManagerRuntimeControls({
      cfg,
      sessionKey: agyHandle.sessionKey,
      runtime,
      handle: agyHandle,
      meta: agyMeta({
        modelPinned: true,
        runtimeOptions: { model: "antigravity/claude-opus-5-5" },
      }),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });
    await expect(promise).rejects.toThrow(AcpRuntimeError);
    await expect(promise).rejects.toMatchObject({
      code: "ACP_BACKEND_UNSUPPORTED_CONTROL",
      message:
        "Antigravity CLI's signed-in account does not offer antigravity/claude-opus-5-5 right now. Models offered now: antigravity/gemini-4-neon, antigravity/gemini-4-carbon.",
    });
    expect(readLiveModels).toHaveBeenCalledTimes(2);
    expect(setConfigOption).not.toHaveBeenCalled();
  });

  it("does not re-read when an unknown effort-suffixed pin is absent from a full list", async () => {
    rememberOwnOfferedModels("agy-local", { available: ["gemini-4-neon", "claude-opus-5-5"] });
    const { runtime, readLiveModels } = agyRuntime({
      liveLists: [{ availableModels: ["gemini-4-neon", "claude-opus-5-5"], currentModel: "gemini-4-neon" }],
    });
    await expect(
      verifyOwnSignInPinnedModel({
        runtime,
        handle: agyHandle,
        meta: agyMeta({
          modelPinned: true,
          runtimeOptions: { model: "antigravity/claude-opus-5-5-high" },
        }),
        sessionKey: agyHandle.sessionKey,
      }),
    ).rejects.toMatchObject({
      code: "ACP_BACKEND_UNSUPPORTED_CONTROL",
      message:
        "Antigravity CLI's signed-in account does not offer antigravity/claude-opus-5-5-high right now. Models offered now: antigravity/gemini-4-neon, antigravity/claude-opus-5-5.",
    });
    expect(readLiveModels).toHaveBeenCalledTimes(1);
  });

  it("refuses instead of silently falling back when setConfigOption rejects an own-sign-in pinned model", async () => {
    const { runtime } = agyRuntime({ rejectSetModel: true });
    await expect(
      applyManagerRuntimeControls({
        cfg,
        sessionKey: agyHandle.sessionKey,
        runtime,
        handle: agyHandle,
        meta: agyMeta({
          modelPinned: true,
          runtimeOptions: { model: "antigravity/claude-opus-5-5" },
        }),
        getCachedRuntimeState: () => null,
        platform: "linux",
      }),
    ).rejects.toMatchObject({
      code: "ACP_BACKEND_UNSUPPORTED_CONTROL",
      message: expect.stringContaining("antigravity/claude-opus-5-5"),
    });
  });

  it("starts nothing and refuses when an Antigravity own-sign-in saved model names a forgotten sign-in with a removal record", async () => {
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    const prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    const prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-own-signin-removed-"));
    const tempAgentDir = path.join(tempDir, "agent");
    fs.mkdirSync(tempAgentDir, { recursive: true });
    process.env.PLAYER_ONE_STATE_DIR = tempDir;
    process.env.PLAYER_ONE_AGENT_DIR = tempAgentDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
    setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
    saveAuthProfileStore({ version: 1, profiles: {} });
    clearRuntimeAuthProfileStoreSnapshots();

    try {
      const forgottenSignIn = "google-antigravity:node-old";
      recordRemovedAccounts([forgottenSignIn], "operator", Date.UTC(2026, 11, 21));
      const { runtime, readLiveModels, setConfigOption } = agyRuntime({
        liveLists: [{ availableModels: ["gemini-4-neon", "claude-opus-5-5"], currentModel: "gemini-4-neon" }],
      });

      const promise = applyManagerRuntimeControls({
        cfg,
        sessionKey: agyHandle.sessionKey,
        runtime,
        handle: agyHandle,
        meta: agyMeta({
          modelPinned: true,
          runtimeOptions: { model: `antigravity/claude-opus-5-5@${forgottenSignIn}` },
        }),
        getCachedRuntimeState: () => null,
        platform: "linux",
      });

      await expect(promise).rejects.toThrow(AcpRuntimeError);
      await expect(promise).rejects.toMatchObject({
        code: "ACP_BACKEND_UNSUPPORTED_CONTROL",
        message: expect.stringMatching(
          /agy-local's chosen model antigravity\/claude-opus-5-5 is on removed .*change it on the agent's page/,
        ),
      });
      expect(readLiveModels).not.toHaveBeenCalled();
      expect(setConfigOption).not.toHaveBeenCalled();
    } finally {
      setRoutingDbPathForTests(null);
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      if (prevAgentDir === undefined) {
        delete process.env.PLAYER_ONE_AGENT_DIR;
      } else {
        process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
      }
      if (prevSingleStore === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
      }
      recheckAuthSingleStoreEnabled();
      clearRuntimeAuthProfileStoreSnapshots();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("verifyHarnessModelAccountNotRemoved", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "manager-controls-removed-"));
    setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("refuses when the chosen model names a removed account with a removal record", () => {
    const removed = "anthropic:via:cliproxy:a2";
    recordRemovedAccounts([removed], "operator", Date.UTC(2026, 11, 21));
    expect(() =>
      verifyHarnessModelAccountNotRemoved({
        rawModel: `anthropic/claude-opus-5-5@${removed}`,
        sessionKey: "agent:coder-x:acp:s1",
        store: { version: 1, profiles: {} },
      }),
    ).toThrow(/coder-x's chosen model anthropic\/claude-opus-5-5 is on removed Claude.*change it on the agent's page/);
  });

  it("refuses an account its router deleted only where the chat picked it, not on its agent's own model", () => {
    const deleted = "anthropic:via:cliproxy:a2";
    recordRemovedAccounts([deleted], "router-dropped", Date.UTC(2026, 0, 5));
    const check = (pickedForChat: boolean) => () =>
      verifyHarnessModelAccountNotRemoved({
        rawModel: `anthropic/claude-opus-5-5@${deleted}`,
        sessionKey: "agent:coder-x:acp:s1",
        pickedForChat,
        store: { version: 1, profiles: {} },
      });
    expect(check(true)).toThrow(/is on removed Claude/);
    expect(check(false)).not.toThrow();
  });

  it("does not refuse when missing without a removal record, or when present in the store", () => {
    const profile = "anthropic:via:cliproxy:a2";
    expect(() =>
      verifyHarnessModelAccountNotRemoved({
        rawModel: `anthropic/claude-opus-5-5@${profile}`,
        sessionKey: "agent:coder-x:acp:s1",
        store: { version: 1, profiles: {} },
      }),
    ).not.toThrow();

    recordRemovedAccounts([profile], "operator", Date.UTC(2026, 11, 21));
    expect(() =>
      verifyHarnessModelAccountNotRemoved({
        rawModel: `anthropic/claude-opus-5-5@${profile}`,
        sessionKey: "agent:coder-x:acp:s1",
        store: {
          version: 1,
          profiles: { [profile]: { type: "api_key", provider: "anthropic", key: "k" } }, // secret-scan-ok
        },
      }),
    ).not.toThrow();
  });
});
