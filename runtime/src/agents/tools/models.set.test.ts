/**
 * `models set`: one of the instance's model defaults. Who counts as admin is
 * the main agent (the instance's default agent, from the caller's own session
 * key): it writes the setting as the admin page does. Any other agent never
 * writes; it raises a `model-default` card, and only the operator's approval
 * writes the change. The loopback gateway is faked (the purposes answer, the
 * config); the permission-request registry is real, with a host whose apply is
 * the real model-defaults helper, so a write can only come from the approval.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFixtureCatalogue } from "../../../test/helpers/models.js";

const state = vi.hoisted(() => ({ usable: true }));

const loopbackRequest = vi.fn(async (method: string, _params: Record<string, unknown>): Promise<unknown> => {
  if (method === "models.purposes") {
    return {
      revision: 1,
      purposes: {
        speech: {
          providers: [
            {
              provider: "player-one-fixture-am",
              rows: [
                { id: "am-speech-fast", name: "Fixture AM Speech Fast" },
                { id: "am-speech-alt", name: "Fixture AM Speech Alt" },
              ],
              default: "am-speech-fast",
              usable: state.usable,
              ...(state.usable ? {} : { reason: "not-connected" }),
            },
          ],
        },
        embedding: {
          providers: [
            {
              provider: "player-one-fixture-embed",
              rows: [{ id: "embed-small", name: "Fixture Embed Small", dimensions: 512 }],
              usable: true,
            },
          ],
        },
      },
    };
  }
  if (method === "config.get") {
    return { hash: "base-hash", config: {} };
  }
  return {};
});

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({ request: (method: string, params: Record<string, unknown>) => loopbackRequest(method, params) }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({ agents: { list: [{ id: "main", default: true }, { id: "helper" }] } }),
}));

useFixtureCatalogue();

const { createModelsTool } = await import("./models.js");
const { createPermissionRequestTool } = await import("./permission-request-tool.js");
const { applyModelDefaultChange } = await import("./model-defaults.js");
const {
  configurePermissionRequests,
  listPermissionRequests,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} = await import("../../permission-requests/registry.js");

const MAIN = "agent:main:main";
const HELPER = "agent:helper:main";

type ToolResult = Record<string, unknown>;

function run(sessionKey: string, params: Record<string, unknown>): Promise<ToolResult> {
  const agentId = sessionKey.split(":")[1] ?? "main";
  return (
    createModelsTool({
      sessionKey,
      operatorDeviceTurn: { sessionKey, agentId, origin: { origin: "operator", passedOn: false } },
    }).execute as (id: string, params: Record<string, unknown>) => Promise<ToolResult>
  )("call", { action: "set", ...params });
}

function writes(): unknown[] {
  return loopbackRequest.mock.calls
    .filter(([method]) => method === "config.patch")
    .map(([, params]) => JSON.parse(String(params.raw)));
}

/** The writes to a kind's two lists: the routing store, not the config. */
function kindWrites(): unknown[] {
  return loopbackRequest.mock.calls.filter(([method]) => method === "routing.kind.set").map(([, params]) => params);
}

const SPEECH_WRITE = {
  agents: { defaults: { voiceModels: { speech: { "player-one-fixture-am": "am-speech-alt" } } } },
};

beforeEach(() => {
  loopbackRequest.mockClear();
  state.usable = true;
  resetPermissionRequestsForTests();
  configurePermissionRequests({
    describeAgent: async (id) => ({ id, name: id === "main" ? "Nova" : "Helper", sandboxed: false }),
    apply: async (record) => {
      if (record.change.kind === "model-default") {
        await applyModelDefaultChange(record.change);
      }
    },
    appendPassive: async () => undefined,
    deliverTurn: async () => undefined,
  });
});

afterEach(() => resetPermissionRequestsForTests());

describe("models set, as the main agent", () => {
  it("writes the setting as its admin page does, naming the successor of a replaced id", async () => {
    const result = await run(MAIN, { setting: "speech", model: "player-one-fixture-am/am-speech-old" });
    expect(result).toMatchObject({
      status: "ok",
      applied: true,
      setting: "speech",
      model: "player-one-fixture-am/am-speech-alt",
    });
    expect(String(result.note)).toContain("is now the default speech model");
    expect(String(result.note)).toContain("replaced am-speech-old");
    expect(writes()).toEqual([SPEECH_WRITE]);
    expect(listPermissionRequests()).toEqual([]);
  });

  it("never rebuilds a memory index on its own: an embedding change asks the operator on a card, even for the main agent", async () => {
    const noReason = await run(MAIN, { setting: "embedding", model: "player-one-fixture-embed/embed-small" });
    expect(noReason).toMatchObject({ status: "error", error: "reason_required" });
    expect(String(noReason.message)).toContain("only the operator confirms");
    const asked = await run(MAIN, {
      setting: "embedding",
      model: "player-one-fixture-embed/embed-small",
      reason: "The operator asked for a larger embedding model",
    });
    expect(asked).toMatchObject({ status: "ok", applied: false, pending: true });
    expect(String(asked.note)).toContain("blind until it finishes");
    // A confirm argument is no confirmation: nothing is written until the operator approves the card.
    const again = await run(MAIN, {
      setting: "embedding",
      model: "player-one-fixture-embed/embed-small",
      reason: "x",
      confirm: true,
    });
    expect(again).toMatchObject({ applied: false });
    expect(writes()).toEqual([]);
    expect(kindWrites()).toEqual([]);
    const [request] = listPermissionRequests();
    await resolvePermissionRequest({ id: request?.id ?? "", decision: "approve", resolvedBy: "operator" });
    // The approval is the operator's confirmation: the write to the embeddings list carries it.
    expect(kindWrites()).toEqual([
      {
        kind: "embedding",
        routable: ["player-one-fixture-embed/embed-small"],
        notRoutable: [],
        confirmRebuild: true,
      },
    ]);
  });

  it("refuses a model this installation cannot use for the job, and writes nothing", async () => {
    state.usable = false;
    const result = await run(MAIN, { setting: "speech", model: "player-one-fixture-am/am-speech-fast" });
    expect(result).toMatchObject({ status: "error", error: "set_refused" });
    expect(String(result.message)).toContain("has no account on this instance");
    expect(writes()).toEqual([]);
  });
});

describe("models set, as any other agent", () => {
  it("raises a card and writes nothing until the operator approves", async () => {
    const result = await run(HELPER, {
      setting: "speech",
      model: "player-one-fixture-am/am-speech-alt",
      reason: "The operator asked for quicker spoken replies",
    });
    expect(result).toMatchObject({
      status: "ok",
      applied: false,
      pending: true,
      question: "Helper asks to make Fixture AM Speech Alt the default speech model",
    });
    expect(writes()).toEqual([]);
    const [request] = listPermissionRequests();
    expect(request).toMatchObject({ requesterId: "helper", targetId: "helper", change: { kind: "model-default" } });

    await resolvePermissionRequest({ id: request?.id ?? "", decision: "approve", resolvedBy: "operator" });
    expect(writes()).toEqual([SPEECH_WRITE]);
  });

  it("writes nothing when the operator says no", async () => {
    await run(HELPER, { setting: "speech", model: "player-one-fixture-am/am-speech-alt", reason: "x" });
    const [request] = listPermissionRequests();
    await resolvePermissionRequest({ id: request?.id ?? "", decision: "deny", resolvedBy: "operator" });
    expect(writes()).toEqual([]);
  });

  it("asks once for the same change, and not at all without a reason or for an unusable model", async () => {
    await run(HELPER, { setting: "speech", model: "player-one-fixture-am/am-speech-alt", reason: "x" });
    const again = await run(HELPER, { setting: "speech", model: "player-one-fixture-am/am-speech-alt", reason: "x" });
    expect(again).toMatchObject({ pending: true, alreadyAsked: true });
    expect(listPermissionRequests()).toHaveLength(1);

    expect(await run(HELPER, { setting: "speech", model: "player-one-fixture-am/am-speech-fast" })).toMatchObject({
      status: "error",
      error: "reason_required",
    });
    state.usable = false;
    expect(
      await run(HELPER, { setting: "speech", model: "player-one-fixture-am/am-speech-fast", reason: "x" }),
    ).toMatchObject({
      status: "error",
      error: "set_refused",
    });
    expect(listPermissionRequests()).toHaveLength(1);
    expect(writes()).toEqual([]);
  });
});

describe("permission_request and a model default", () => {
  it("does not raise one: that is the models tool's, which resolves the model first", async () => {
    const tool = createPermissionRequestTool({
      agentId: "helper",
      sessionKey: HELPER,
      operatorDeviceTurn: { sessionKey: HELPER, agentId: "helper", origin: { origin: "operator", passedOn: false } },
    });
    const result = (await tool.execute("call", {
      kind: "model-default",
      setting: "speech",
      provider: "player-one-fixture-am",
      model: "am-speech-alt",
      label: "Fixture AM Speech Alt",
      reason: "x",
    })) as { content: Array<{ text: string }> };
    expect(result.content[0]?.text).toContain("use models(action=set)");
    expect(listPermissionRequests()).toEqual([]);
  });
});
