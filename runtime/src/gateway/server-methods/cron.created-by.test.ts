/**
 * A job created over the RPC carries the identity of the connection that asked
 * for it.
 *
 * `createdBy` is the first rung of the owner ladder a scheduled run climbs, and
 * a dashboard chat's session key names no person -- so a task made from the
 * dashboard has no owner at all unless the creating identity is stamped on it.
 * 3adbeef5c made `createJob` KEEP the field, which fixed the cron tool's path;
 * it did not reach `cron.add`, because nothing on that path ever wrote one. The
 * 0.3.206 integration-2 probe on mai created a job through `cron.add` and read
 * the consequence in the run's own log: `elevation unresolved (no owner identity
 * on the job)` (finding 6).
 *
 * So the gateway stamps it from the identity it already holds, and a wire value
 * is accepted only as a restatement of that identity -- provenance a caller may
 * write for itself is not provenance. The in-process cron tool connects as a
 * backend client with no channel identity, and its calls are untouched.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EasyConfig } from "../../config/config.js";
import { resolveCronRunElevation } from "../../cron/isolated-agent/elevation.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";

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
const infoMock = vi.fn();

/** The dashboard chat the operator was in when they asked for the task. */
const DASHBOARD_SESSION_KEY = "agent:main:dashboard:27d393f1-1874-414d-b894-9d999809077f";

/** What a browser dashboard sends on connect. */
function chatUiClient() {
  return {
    connect: {
      client: {
        id: GATEWAY_CLIENT_IDS.WEBCHAT_UI,
        version: "0.3.206",
        platform: "browser",
        mode: GATEWAY_CLIENT_MODES.WEBCHAT,
      },
    },
  } as never;
}

/** What the in-process cron tool sends: a backend client, no channel identity. */
function backendClient() {
  return {
    connect: {
      client: {
        id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
        version: "0.3.206",
        platform: "node",
        mode: GATEWAY_CLIENT_MODES.BACKEND,
      },
    },
  } as never;
}

function addParams(overrides: Record<string, unknown> = {}) {
  return {
    name: "weekly summary",
    enabled: true,
    sessionKey: DASHBOARD_SESSION_KEY,
    schedule: { kind: "cron", expr: "0 9 * * 1" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "summarise the week" },
    delivery: { mode: "none" },
    ...overrides,
  };
}

async function callAdd(params: Record<string, unknown>, client: unknown) {
  const respond = vi.fn();
  await cronHandlers["cron.add"]({
    params,
    respond: respond as never,
    context: { cron: { add: addMock }, logGateway: { info: infoMock } } as never,
    client: client as never,
    req: { type: "req", id: "req-1", method: "cron.add" },
    isWebchatConnect: () => false,
  });
  return respond;
}

/** The job create as it reached the store, which is what gets persisted. */
function storedCreate(): Record<string, unknown> {
  return addMock.mock.calls[0]?.[0] as Record<string, unknown>;
}

beforeEach(() => {
  // The store echoes what it was asked to create, as `createJob` does for every
  // field it keeps.
  addMock.mockReset().mockImplementation(async (create: Record<string, unknown>) => ({
    id: "job-abc",
    createdAtMs: 1,
    updatedAtMs: 1,
    state: {},
    ...create,
  }));
  infoMock.mockReset();
});

describe("cron.add provenance", () => {
  it("stamps the calling dashboard client's identity when the wire carries none", async () => {
    const respond = await callAdd(addParams(), chatUiClient());

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(storedCreate().createdBy).toEqual({ provider: "webchat", senderId: GATEWAY_CLIENT_IDS.WEBCHAT_UI });
    // And it comes back on the job, so a caller reading the response sees the
    // owner its task now has.
    const job = respond.mock.calls[0]?.[1] as { createdBy?: unknown } | undefined;
    expect(job?.createdBy).toEqual({ provider: "webchat", senderId: GATEWAY_CLIENT_IDS.WEBCHAT_UI });
  });

  it("accepts a wire value that restates that identity", async () => {
    const respond = await callAdd(
      addParams({ createdBy: { provider: "webchat", senderId: GATEWAY_CLIENT_IDS.WEBCHAT_UI } }),
      chatUiClient(),
    );

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(storedCreate().createdBy).toEqual({ provider: "webchat", senderId: GATEWAY_CLIENT_IDS.WEBCHAT_UI });
  });

  it("refuses a wire value that names somebody else, and says whose identity it holds", async () => {
    const respond = await callAdd(
      addParams({ createdBy: { provider: "telegram", senderId: "123456789" } }),
      chatUiClient(),
    );

    expect(respond.mock.calls[0]?.[0]).toBe(false);
    const message = String((respond.mock.calls[0]?.[2] as { message?: string })?.message ?? "");
    expect(message).toContain("createdBy does not match this connection's identity");
    expect(message).toContain("provider=webchat");
    expect(message).toContain(`senderId=${GATEWAY_CLIENT_IDS.WEBCHAT_UI}`);
    // Nothing was created.
    expect(addMock).not.toHaveBeenCalled();
  });

  it("refuses an account the gateway never verified", async () => {
    const respond = await callAdd(
      addParams({
        createdBy: { provider: "webchat", senderId: GATEWAY_CLIENT_IDS.WEBCHAT_UI, accountId: "someone-elses" },
      }),
      chatUiClient(),
    );

    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(addMock).not.toHaveBeenCalled();
  });

  it("leaves the in-process cron tool's own stamp alone", async () => {
    // The tool stamps the turn's channel identity itself and reaches the gateway
    // as a backend client. There is no connection identity to check it against,
    // so the call is exactly what it was before this fix.
    const toolStamp = { provider: "telegram", senderId: "123456789" };
    const respond = await callAdd(addParams({ createdBy: toolStamp }), backendClient());

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(storedCreate().createdBy).toEqual(toolStamp);
  });

  it("stamps nothing for a connection with no client info at all", async () => {
    const respond = await callAdd(addParams(), null);

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(storedCreate().createdBy).toBeUndefined();
  });
});

describe("the run the stamped job produces", () => {
  /** The provisioned tenant: elevation on, the web-chat wildcard, no tools.exec. */
  const TENANT_CONFIG = {
    agents: { list: [{ id: "main", default: true }] },
    tools: { elevated: { enabled: true, allowFrom: { webchat: ["*"] } } },
  } as unknown as EasyConfig;

  it("names createdBy in the decision the cron start line logs", async () => {
    await callAdd(addParams(), chatUiClient());
    const createdBy = storedCreate().createdBy;

    const elevation = resolveCronRunElevation({
      cfg: TENANT_CONFIG,
      agentId: "main",
      job: { createdBy, sessionKey: DASHBOARD_SESSION_KEY, payload: { kind: "agentTurn", message: "x" } } as never,
    });

    // The probe read `elevation unresolved (no owner identity on the job)`. The
    // ladder's first rung is live now, and the line says which rung answered.
    expect(elevation.decision).toContain("createdBy");
    expect(elevation.decision).not.toContain("no owner identity");
  });
});
