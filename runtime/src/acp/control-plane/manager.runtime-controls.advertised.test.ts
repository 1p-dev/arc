import { beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import type { HarnessRoute } from "../../agents/harness-model.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { AcpRuntime, AcpRuntimeStatus } from "../runtime/types.js";
import type { SessionAcpMeta } from "./manager.types.js";

// agency-agent#852: before a turn sends the harness a model, the agent's
// advertised list (the runtime's status) decides whether it is sent. The route
// is stubbed so a catalogue default can name a fixture row; the choice itself
// (chooseHarnessModel) runs for real on the fixture catalogue.

const route = vi.hoisted(() => ({ next: undefined as HarnessRoute | undefined }));

vi.mock("../../agents/harness-model.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveHarnessRoute: () => route.next,
}));

const { applyManagerRuntimeControls, chooseSessionHarnessModel } = await import("./manager.runtime-controls.js");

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
const handle = { sessionKey: "agent:codex:acp:s1", backend: "acpx", runtimeSessionName: "runtime-1" };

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
    const { sentModel, result } = await apply("codex", { availableModels: [mid().id], currentModel: mid().id });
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

  it("treats the session's own model as a pin", async () => {
    const { sentModel, result } = await apply(
      "codex",
      { availableModels: [top().id], currentModel: top().id },
      { runtimeOptions: { model: mid().ref } },
    );
    expect(sentModel).toBeUndefined();
    expect(result.modelNotice).toContain("the model pinned for it");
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

describe("the notice is worded by how the backend launches the agent (agency-agent#852 follow-up)", () => {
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

  it("names Player One's bundled adapter when the backend runs one", async () => {
    const top = fixtureModel("l17-top");
    route.next = { model: top.ref, source: "catalogue" };
    const describeAgent = vi.fn(async () => ({ kind: "bundled" as const, package: "@player-one-fixture/l17-adapter" }));
    const result = await applyWith(describeAgent, ["some-cli-only-model"]);
    expect(describeAgent).toHaveBeenCalledWith({ agent: "codex", cwd: "/workspace/l17" });
    expect(result.modelNotice).toBe(
      `Player One's bundled codex adapter (@player-one-fixture/l17-adapter) doesn't offer ${top.id}; used its own default.`,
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

describe("the model the agent reports as current (agency-agent#852 follow-up)", () => {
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

  it("is the agent's own default when it refuses the model sent", async () => {
    const top = fixtureModel("l17-top");
    route.next = { model: top.ref, source: "catalogue" };
    const created = runtimeWithStatuses([{ availableModels: [top.id], currentModel: "cli-model-a" }], true);
    const result = await run(created);
    expect(result.currentModel).toBe("cli-model-a");
    expect(created.getStatus).toHaveBeenCalledTimes(1);
  });

  it("is absent, with no second read, when the agent names no current model", async () => {
    route.next = { model: fixtureModel("l17-top").ref, source: "catalogue" };
    const created = runtimeWithStatuses([{ summary: "status=alive" }]);
    const result = await run(created);
    expect(result.currentModel).toBeUndefined();
    expect(created.getStatus).toHaveBeenCalledTimes(1);
  });
});
