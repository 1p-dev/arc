/**
 * Who wrote a scheduled job's words (`cron/written-by.ts`): the gateway stamps
 * `writtenBy: "operator"` from the CALLER, never from params. Only an operator
 * connection (the owner's own dashboard or CLI) stamps it; the runtime's
 * backend client, which the cron and timer tools and a coding harness call
 * through, never does, whatever origin its job carries; and another caller's
 * edit clears it. An agent's choice of a model outside routing counts the
 * words of a stamped job only (agents/agent-model-choice.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";

vi.mock("../../cron/delivery-preflight.js", () => ({
  checkCronDeliveryResolvable: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: vi.fn(() => ({ channels: {} })),
}));

vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveDefaultAgentId: vi.fn(() => "main"),
}));

const { cronHandlers } = await import("./cron.js");

const addMock = vi.fn();
const updateMock = vi.fn();

function client(id: string, mode: string, extra: Record<string, unknown> = {}) {
  return { connect: { client: { id, version: "4.0.30", platform: "test", mode, ...extra } } };
}

const dashboard = client(GATEWAY_CLIENT_IDS.WEBCHAT_UI, GATEWAY_CLIENT_MODES.WEBCHAT);
const operatorCli = client(GATEWAY_CLIENT_IDS.CLI, GATEWAY_CLIENT_MODES.CLI);
/** The cron and timer tools' socket: the runtime's backend client under the agent's name, allowed to vouch for a turn's identity. */
const agentCronTool = {
  ...client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, GATEWAY_CLIENT_MODES.BACKEND, {
    displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME,
  }),
  internal: { allowCronCreatedBy: true },
};
/** A coding harness's synthetic client: the backend client id, whatever its key's scopes. */
const harness = {
  ...client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, GATEWAY_CLIENT_MODES.BACKEND, { displayName: "my harness" }),
  internal: { apiKeyCaller: { keyId: "ak_1", scopes: ["mcp.owner"], allowedMethods: new Set(["cron.add"]) } },
};

// `cron.update` reads the job an edit reshapes, to check the job it makes (`agents/harness-permissions/job-maker.ts`); none here.
const context = {
  cron: { add: addMock, update: updateMock, list: vi.fn(async () => []) },
  logGateway: { info: vi.fn() },
} as never;

function addParams(overrides: Record<string, unknown> = {}) {
  return {
    name: "nightly review",
    enabled: true,
    schedule: { kind: "cron", expr: "0 21 * * *" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Review the day on openai/gpt-6-sol." },
    delivery: { mode: "none" },
    ...overrides,
  };
}

async function call(method: "cron.add" | "cron.update", params: Record<string, unknown>, caller: unknown) {
  const respond = vi.fn();
  await cronHandlers[method]({
    params,
    respond: respond as never,
    context,
    client: caller as never,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  });
  return respond;
}

beforeEach(() => {
  addMock.mockReset().mockImplementation(async (create: Record<string, unknown>) => ({ id: "job-1", ...create }));
  updateMock.mockReset().mockImplementation(async (id: string, patch: Record<string, unknown>) => ({ id, patch }));
});

describe("cron.add: who wrote the job's words", () => {
  it("stamps the operator for a job their own dashboard or CLI makes", async () => {
    for (const caller of [dashboard, operatorCli]) {
      addMock.mockClear();
      const respond = await call("cron.add", addParams(), caller);
      expect(respond.mock.calls[0]?.[0]).toBe(true);
      expect(addMock.mock.calls[0]?.[0]).toMatchObject({ writtenBy: "operator" });
    }
  });

  it("stamps nothing for a job an agent's cron tool or a harness makes, even one acting as the operator's turn", async () => {
    // The cron tool states the origin of the turn that set the job: in the operator's own chat, `operator`.
    const cases: [unknown, Record<string, unknown>][] = [
      [agentCronTool, { kind: "agentTurn", message: "use openai/gpt-6-sol", origin: "operator" }],
      [harness, { kind: "agentTurn", message: "use openai/gpt-6-sol" }],
    ];
    for (const [caller, payload] of cases) {
      addMock.mockClear();
      const respond = await call("cron.add", addParams({ payload }), caller);
      expect(respond.mock.calls[0]?.[0]).toBe(true);
      expect(addMock.mock.calls[0]?.[0]).not.toHaveProperty("writtenBy");
    }
  });

  it("refuses the stamp on the wire from anyone, the operator's own connection included", async () => {
    for (const caller of [dashboard, agentCronTool]) {
      const respond = await call("cron.add", addParams({ writtenBy: "operator" }), caller);
      expect(respond.mock.calls[0]?.[0]).toBe(false);
    }
    expect(addMock).not.toHaveBeenCalled();
  });
});

describe("cron.update: an edit by anyone else clears it", () => {
  it("clears the stamp when an agent's tool or a harness edits the job, whatever it changes", async () => {
    for (const patch of [{ payload: { kind: "agentTurn", message: "use openai/gpt-6-sol" } }, { enabled: false }]) {
      for (const caller of [agentCronTool, harness]) {
        updateMock.mockClear();
        const respond = await call("cron.update", { id: "job-1", patch }, caller);
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        const sent = updateMock.mock.calls[0]?.[1] as Record<string, unknown>;
        expect(Object.hasOwn(sent, "writtenBy")).toBe(true);
        expect(sent.writtenBy).toBeUndefined();
      }
    }
  });

  it("stamps the operator when they save the job's message, and leaves it alone on their other edits", async () => {
    const saved = await call(
      "cron.update",
      { id: "job-1", patch: { payload: { kind: "agentTurn", message: "Review on openai/gpt-6-sol." } } },
      dashboard,
    );
    expect(saved.mock.calls[0]?.[0]).toBe(true);
    expect(updateMock.mock.calls[0]?.[1]).toMatchObject({ writtenBy: "operator" });

    updateMock.mockClear();
    await call("cron.update", { id: "job-1", patch: { enabled: false } }, operatorCli);
    expect(Object.hasOwn(updateMock.mock.calls[0]?.[1] as object, "writtenBy")).toBe(false);
  });

  it("refuses the stamp on the wire in a patch", async () => {
    const respond = await call("cron.update", { id: "job-1", patch: { writtenBy: "operator" } }, dashboard);
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(updateMock).not.toHaveBeenCalled();
  });
});
