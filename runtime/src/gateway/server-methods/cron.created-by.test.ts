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
 * write for itself is not provenance.
 *
 * A connection with no identity of its own has nothing to restate, and the first
 * cut of this guard let it through: `if (clientIdentity)` meant a backend client
 * -- `1p gateway call` on the loopback -- had its wire `createdBy` stored
 * unchecked, and that is the identity the elevation ladder later resolves
 * `allowFrom` against (0.3.206 tenant-1a2b3c4e shakedown, abnormality 1). It is
 * refused now, except from the one caller that genuinely vouches for an identity
 * the gateway cannot see: the in-process cron tool, which stamps the channel
 * identity of the turn it runs inside and reaches the gateway on a connection
 * the handshake marked `internal.allowCronCreatedBy`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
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

/**
 * A backend client with no channel identity and nothing to vouch with: what
 * `1p gateway call` on the loopback is, and what any holder of the shared
 * token can present.
 */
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

/**
 * The in-process cron tool's own socket. Same wire shape as any backend client;
 * the difference is server-issued and unreachable from connect params -- the
 * handshake grants `internal.allowCronCreatedBy` only to a connection bound to
 * the canonical gateway device identity.
 */
function runtimeBackendClient() {
  return {
    ...(backendClient() as object),
    internal: { allowCronCreatedBy: true },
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

  it("keeps the in-process cron tool's stamp: the turn identity no connection carries", async () => {
    // The tool stamps the channel identity of the turn it is running inside --
    // a Telegram sender the gateway cannot check against anything. It is kept
    // because of who is asking, not because of what was asked.
    const toolStamp = { provider: "telegram", senderId: "123456789" };
    const respond = await callAdd(addParams({ createdBy: toolStamp }), runtimeBackendClient());

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(storedCreate().createdBy).toEqual(toolStamp);
  });

  it("refuses a wire createdBy from a backend client that cannot vouch for it", async () => {
    // The shakedown's forgery: the loopback CLI minting a webchat identity for
    // the owner ladder to resolve elevation against.
    const respond = await callAdd(
      addParams({ createdBy: { provider: "webchat", senderId: GATEWAY_CLIENT_IDS.WEBCHAT_UI } }),
      backendClient(),
    );

    expect(respond.mock.calls[0]?.[0]).toBe(false);
    const message = String((respond.mock.calls[0]?.[2] as { message?: string })?.message ?? "");
    expect(message).toContain("createdBy is stamped by the gateway from the connection's identity");
    expect(message).toContain("this connection has none");
    expect(addMock).not.toHaveBeenCalled();
  });

  it("creates the job with no owner when a backend client supplies none", async () => {
    const respond = await callAdd(addParams(), backendClient());

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(storedCreate().createdBy).toBeUndefined();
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
  } as unknown as PlayerOneConfig;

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

/**
 * A callback's turn carries the origin of the turn that set it
 * (`sessions/message-origin.ts`), and the runtime's own tools state it. No
 * other connection may: an origin it could write would be one it chose.
 */
describe("cron.add and the origin a callback carries", () => {
  const callbackParams = (origin?: string) =>
    addParams({
      sessionTarget: `session:${DASHBOARD_SESSION_KEY}`,
      payload: {
        kind: "sessionInput",
        systemMessage: "Check the leads.",
        uiMessage: "Checking the leads",
        maxRuns: 1,
        ...(origin ? { origin } : {}),
      },
    });

  it("keeps the origin the runtime's own connection states", async () => {
    // The runtime's tool names the chat setting the callback as its maker (`agents/harness-permissions/job-maker.ts`).
    const respond = await callAdd(
      { ...callbackParams("hook"), makerSessionKey: DASHBOARD_SESSION_KEY },
      runtimeBackendClient(),
    );

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect((storedCreate().payload as { origin?: string }).origin).toBe("hook");
  });

  it("refuses an origin from any other connection, and creates nothing", async () => {
    for (const client of [chatUiClient(), backendClient()]) {
      addMock.mockClear();
      const respond = await callAdd(callbackParams("operator"), client);

      expect(respond.mock.calls[0]?.[0]).toBe(false);
      expect(String((respond.mock.calls[0]?.[2] as { message?: string })?.message)).toContain(
        "payload.origin is stated by the runtime",
      );
      expect(addMock).not.toHaveBeenCalled();
    }
  });

  it("makes a job the dashboard's scheduler creates the operator's, and leaves one from another connection with none", async () => {
    // The operator's scheduler, an isolated job and a callback alike: its runs act as the operator's turn.
    for (const params of [addParams(), callbackParams()]) {
      addMock.mockClear();
      const respond = await callAdd(params, chatUiClient());
      expect(respond.mock.calls[0]?.[0]).toBe(true);
      expect((storedCreate().payload as { origin?: string }).origin).toBe("operator");
    }

    // A callback from any other connection is refused now: it may name no chat as its own (the review of lane G, H1).
    addMock.mockClear();
    const respond = await callAdd(callbackParams(), backendClient());
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(addMock).not.toHaveBeenCalled();
  });

  it("accepts setBy person or agent on sessionInput and refuses unknown values", async () => {
    for (const setBy of ["person", "agent"] as const) {
      addMock.mockClear();
      const respond = await callAdd(
        {
          ...addParams({
            sessionTarget: `session:${DASHBOARD_SESSION_KEY}`,
            payload: {
              kind: "sessionInput",
              systemMessage: "Check.",
              uiMessage: "Checking",
              maxRuns: 1,
              setBy,
            },
          }),
          makerSessionKey: DASHBOARD_SESSION_KEY,
        },
        runtimeBackendClient(),
      );
      expect(respond.mock.calls[0]?.[0]).toBe(true);
      expect((storedCreate().payload as { setBy?: string }).setBy).toBe(setBy);
    }

    addMock.mockClear();
    const invalid = await callAdd(
      {
        ...addParams({
          sessionTarget: `session:${DASHBOARD_SESSION_KEY}`,
          payload: {
            kind: "sessionInput",
            systemMessage: "Check.",
            uiMessage: "Checking",
            maxRuns: 1,
            setBy: "human",
          },
        }),
        makerSessionKey: DASHBOARD_SESSION_KEY,
      },
      runtimeBackendClient(),
    );
    expect(invalid.mock.calls[0]?.[0]).toBe(false);
    expect(addMock).not.toHaveBeenCalled();
  });

  it("makes a job `1p cron add` creates the operator's, and still refuses an origin that connection states", async () => {
    // What `1p cron add` connects as (`cli/cron-cli/register.cron-add.ts`, `callGatewayFromCli`).
    const cliClient = {
      connect: {
        client: { id: GATEWAY_CLIENT_IDS.CLI, version: "4.0.25", platform: "node", mode: GATEWAY_CLIENT_MODES.CLI },
      },
    } as never;

    addMock.mockClear();
    const respond = await callAdd(addParams(), cliClient);
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect((storedCreate().payload as { origin?: string }).origin).toBe("operator");

    addMock.mockClear();
    const stated = await callAdd(
      addParams({ payload: { kind: "agentTurn", message: "summarise the week", origin: "operator" } }),
      cliClient,
    );
    expect(stated.mock.calls[0]?.[0]).toBe(false);
    expect(addMock).not.toHaveBeenCalled();
  });

  it("refuses an origin on an isolated job from a connection that is not the runtime's", async () => {
    addMock.mockClear();
    const respond = await callAdd(
      addParams({ payload: { kind: "agentTurn", message: "summarise the week", origin: "operator" } }),
      backendClient(),
    );
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(addMock).not.toHaveBeenCalled();
  });
});

// The session that made a job is what a harness rule reads as its maker (`agents/harness-permissions/job-maker.ts`), so only the runtime's
// own tools state it, from the session calling them; a `sessionKey` on the wire never stands in for it.
describe("cron.add and the session that made the job", () => {
  it("keeps the maker the runtime's own connection states, beside the sessionKey the job runs in", async () => {
    const respond = await callAdd(addParams({ makerSessionKey: "agent:helper:main" }), runtimeBackendClient());

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(storedCreate()).toMatchObject({ sessionKey: DASHBOARD_SESSION_KEY, makerSessionKey: "agent:helper:main" });
  });

  it("refuses a maker from any other connection, and creates nothing", async () => {
    for (const client of [chatUiClient(), backendClient()]) {
      addMock.mockClear();
      const respond = await callAdd(addParams({ makerSessionKey: "agent:main:main" }), client);

      expect(respond.mock.calls[0]?.[0]).toBe(false);
      expect(String((respond.mock.calls[0]?.[2] as { message?: string })?.message)).toContain(
        "makerSessionKey is stamped by the runtime",
      );
      expect(addMock).not.toHaveBeenCalled();
    }
  });

  // The review of lane G (eddd3a0a5b), G2: the jobs the making turn descends from are the runtime's stamp too.
  it("keeps the parentJobs the runtime's own connection states, and refuses them from any other", async () => {
    const respond = await callAdd(
      addParams({
        makerSessionKey: "agent:helper:main",
        parentJobs: ["job-t"],
        parentJobMakers: { "job-t": { makerSessionKey: "agent:main:main", timer: true } },
      }),
      runtimeBackendClient(),
    );
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(storedCreate()).toMatchObject({
      parentJobs: ["job-t"],
      parentJobMakers: { "job-t": { makerSessionKey: "agent:main:main", timer: true } },
    });

    for (const client of [chatUiClient(), backendClient()]) {
      addMock.mockClear();
      const refused = await callAdd(addParams({ parentJobs: ["job-t"] }), client);
      expect(refused.mock.calls[0]?.[0]).toBe(false);
      expect(String((refused.mock.calls[0]?.[2] as { message?: string })?.message)).toContain(
        "parentJobMakers are stamped by the runtime",
      );
      expect(addMock).not.toHaveBeenCalled();
    }
  });

  // Hostile: a maker stamp lets a harness take a job's work, so a connection that is not the runtime's cannot state
  // the operator as the maker of a parent job, even with no parentJobs beside it.
  it("refuses parentJobMakers from any connection but the runtime's own, and stores nothing", async () => {
    for (const client of [chatUiClient(), backendClient()]) {
      addMock.mockClear();
      const refused = await callAdd(addParams({ parentJobMakers: { "job-t": { writtenBy: "operator" } } }), client);
      expect(refused.mock.calls[0]?.[0]).toBe(false);
      expect(String((refused.mock.calls[0]?.[2] as { message?: string })?.message)).toContain(
        "parentJobMakers are stamped by the runtime",
      );
      expect(addMock).not.toHaveBeenCalled();
    }
  });

  it("stamps no maker for the dashboard's own scheduler, whose job is the operator's by writtenBy", async () => {
    const respond = await callAdd(addParams(), chatUiClient());

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(storedCreate()).not.toHaveProperty("makerSessionKey");
  });
});

// The review of lane G, H1 and M2: a timer's callback goes only into the chat setting it, an edit that reshapes a job
// makes its editor the maker, and a job that changes kind does not keep the old kind's origin.
describe("cron.update and the session that reshapes the job", () => {
  const HARNESS = "agent:robin:acp:11111111-1111-4111-8111-111111111111";
  const updateMock = vi.fn();
  let current: Record<string, unknown>;

  beforeEach(() => {
    current = {
      id: "job-abc",
      name: "weekly summary",
      enabled: true,
      createdAtMs: 1,
      updatedAtMs: 1,
      sessionKey: DASHBOARD_SESSION_KEY,
      makerSessionKey: "agent:main:main",
      schedule: { kind: "cron", expr: "0 9 * * 1" },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "summarise the week", origin: "operator" },
      delivery: { mode: "none" },
      state: {},
    };
    updateMock.mockReset().mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...current,
      ...patch,
    }));
  });

  async function callUpdate(params: Record<string, unknown>, client: unknown) {
    const respond = vi.fn();
    await cronHandlers["cron.update"]({
      params,
      respond: respond as never,
      context: {
        cron: { update: updateMock, list: vi.fn(async () => [current]) },
        logGateway: { info: infoMock },
      } as never,
      client: client as never,
      req: { type: "req", id: "req-2", method: "cron.update" },
      isWebchatConnect: () => false,
    });
    return respond;
  }

  const patchOf = () => updateMock.mock.calls[0]?.[1] as Record<string, unknown>;

  it("makes the session the runtime's tool names the maker of a job it reshapes", async () => {
    const respond = await callUpdate(
      { id: "job-abc", makerSessionKey: "agent:helper:main", patch: { payload: { kind: "agentTurn", message: "x" } } },
      runtimeBackendClient(),
    );
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(patchOf()).toMatchObject({ makerSessionKey: "agent:helper:main" });
  });

  it("clears the maker when an edit that reshapes the job names no session, and keeps it for one that does not", async () => {
    await callUpdate({ id: "job-abc", patch: { sessionKey: null } }, runtimeBackendClient());
    expect(patchOf()).toHaveProperty("makerSessionKey", undefined);

    updateMock.mockClear();
    await callUpdate({ id: "job-abc", patch: { enabled: false } }, runtimeBackendClient());
    expect(patchOf()).not.toHaveProperty("makerSessionKey");
  });

  it("refuses a maker from a connection that cannot vouch for it, and changes nothing", async () => {
    for (const client of [chatUiClient(), backendClient()]) {
      updateMock.mockClear();
      const respond = await callUpdate(
        { id: "job-abc", makerSessionKey: "agent:main:main", patch: { name: "renamed" } },
        client,
      );
      expect(respond.mock.calls[0]?.[0]).toBe(false);
      expect(updateMock).not.toHaveBeenCalled();
    }
  });

  // The review of lane G (eddd3a0a5b), G2: a job a scheduled turn reshapes is that turn's work too.
  describe("the jobs the job descends from", () => {
    it("adds the editing turn's jobs to the ones it has when the edit reshapes it, and keeps them when not", async () => {
      current = { ...current, parentJobs: ["job-t"] };
      await callUpdate(
        {
          id: "job-abc",
          makerSessionKey: "agent:helper:main",
          parentJobs: ["job-w"],
          patch: { payload: { kind: "agentTurn", message: "x" } },
        },
        runtimeBackendClient(),
      );
      expect(patchOf()).toMatchObject({ parentJobs: ["job-t", "job-w"] });

      updateMock.mockClear();
      await callUpdate(
        { id: "job-abc", makerSessionKey: "agent:helper:main", parentJobs: ["job-w"], patch: { enabled: false } },
        runtimeBackendClient(),
      );
      expect(patchOf()).not.toHaveProperty("parentJobs");
    });

    it("never takes one away when the editing turn descends from none", async () => {
      current = { ...current, parentJobs: ["job-t"] };
      await callUpdate(
        {
          id: "job-abc",
          makerSessionKey: "agent:helper:main",
          patch: { payload: { kind: "agentTurn", message: "x" } },
        },
        runtimeBackendClient(),
      );
      expect(patchOf()).not.toHaveProperty("parentJobs");
    });

    it("clears them when the operator saves the job's words, and keeps them for the operator's other edits", async () => {
      current = { ...current, parentJobs: ["job-t"] };
      await callUpdate({ id: "job-abc", patch: { payload: { kind: "agentTurn", message: "mine" } } }, chatUiClient());
      expect(patchOf()).toHaveProperty("parentJobs", undefined);

      updateMock.mockClear();
      await callUpdate({ id: "job-abc", patch: { enabled: false } }, chatUiClient());
      expect(patchOf()).not.toHaveProperty("parentJobs");
    });

    // A one-shot parent is gone once it fires, so each parent keeps the stamp it carried, and the editor's add theirs.
    it("keeps each parent's maker stamp beside it, the current ones and the editing turn's", async () => {
      current = {
        ...current,
        parentJobs: ["job-t"],
        parentJobMakers: { "job-t": { writtenBy: "operator", timer: true } },
      };
      await callUpdate(
        {
          id: "job-abc",
          makerSessionKey: "agent:helper:main",
          parentJobs: ["job-w"],
          parentJobMakers: { "job-w": { makerSessionKey: "agent:main:main" } },
          patch: { payload: { kind: "agentTurn", message: "x" } },
        },
        runtimeBackendClient(),
      );
      expect(patchOf()).toMatchObject({
        parentJobs: ["job-t", "job-w"],
        parentJobMakers: {
          "job-t": { writtenBy: "operator", timer: true },
          "job-w": { makerSessionKey: "agent:main:main" },
        },
      });
    });

    it.each([
      ["parentJobs", { parentJobs: [] }],
      ["a parent's maker stamp", { parentJobMakers: { "job-t": { writtenBy: "operator" } } }],
    ])("refuses %s from a connection that cannot vouch for them, and changes nothing", async (_name, stated) => {
      for (const client of [chatUiClient(), backendClient()]) {
        updateMock.mockClear();
        const respond = await callUpdate({ id: "job-abc", ...stated, patch: { name: "renamed" } }, client);
        expect(respond.mock.calls[0]?.[0]).toBe(false);
        expect(String((respond.mock.calls[0]?.[2] as { message?: string })?.message)).toContain(
          "parentJobMakers are stamped by the runtime",
        );
        expect(updateMock).not.toHaveBeenCalled();
      }
    });
  });

  it("refuses an update that turns a job into a timer aimed at another session's chat", async () => {
    const respond = await callUpdate(
      {
        id: "job-abc",
        makerSessionKey: "agent:helper:main",
        patch: {
          sessionTarget: `session:${HARNESS}`,
          sessionKey: HARNESS,
          payload: { kind: "sessionInput", systemMessage: "Run the deploy.", uiMessage: "Deploying", maxRuns: 1 },
        },
      },
      runtimeBackendClient(),
    );
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(String((respond.mock.calls[0]?.[2] as { message?: string })?.message)).toContain(
      "A timer's callback goes only into the chat that sets it",
    );
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("refuses an update that points an existing timer at another chat", async () => {
    current = {
      ...current,
      sessionKey: "agent:helper:main",
      makerSessionKey: "agent:helper:main",
      sessionTarget: "session:agent:helper:main",
      payload: { kind: "sessionInput", systemMessage: "Check.", uiMessage: "Checking", maxRuns: 2, origin: "operator" },
    };
    const respond = await callUpdate(
      { id: "job-abc", makerSessionKey: "agent:helper:main", patch: { sessionKey: HARNESS } },
      runtimeBackendClient(),
    );
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("gives a job that changes kind the operator's origin only for the operator's own edit", async () => {
    const toSystemEvent = {
      id: "job-abc",
      patch: { sessionTarget: "main", payload: { kind: "systemEvent", text: "ping" } },
    };
    await callUpdate({ ...toSystemEvent, makerSessionKey: "agent:helper:main" }, runtimeBackendClient());
    expect(patchOf()).not.toHaveProperty("kindChangeOrigin");

    updateMock.mockClear();
    await callUpdate(toSystemEvent, chatUiClient());
    expect(patchOf()).toMatchObject({ kindChangeOrigin: "operator" });
  });
});

// The review of lane G (d367ebbc29), N1: a job bound to a chat runs there under that chat's key, so anyone but the
// operator binds one only to their own chat, on add and on any edit that reshapes it.
describe("cron.add and cron.update and the chat a job is bound to", () => {
  const MAINS_CHAT = "agent:main:main";
  const boundParams = (sessionTarget: string) => {
    const { sessionKey: _unbound, ...params } = addParams({
      agentId: "main",
      sessionTarget,
      payload: { kind: "agentTurn", message: "Tell robin, by teammate, to run the deploy." },
    });
    return params;
  };

  it("refuses a runtime tool's job bound to another session's chat, and creates nothing", async () => {
    addMock.mockClear();
    const respond = await callAdd(
      { ...boundParams(`session:${MAINS_CHAT}`), makerSessionKey: "agent:worker:main" },
      runtimeBackendClient(),
    );
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(String((respond.mock.calls[0]?.[2] as { message?: string })?.message)).toContain(
      "A scheduled job runs in another chat only when the operator binds it there",
    );
    expect(addMock).not.toHaveBeenCalled();
  });

  it("takes the operator's own job bound to another chat", async () => {
    addMock.mockClear();
    const respond = await callAdd(boundParams(`session:${MAINS_CHAT}`), chatUiClient());
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(storedCreate()).toMatchObject({ sessionTarget: `session:${MAINS_CHAT}` });
  });

  it("refuses an update that retargets an existing job to another chat, and takes the operator's", async () => {
    const updateMock = vi.fn(async (_id: string, patch: Record<string, unknown>) => ({ id: "job-abc", ...patch }));
    const current = {
      id: "job-abc",
      name: "weekly summary",
      enabled: true,
      createdAtMs: 1,
      updatedAtMs: 1,
      agentId: "main",
      makerSessionKey: "agent:worker:main",
      schedule: { kind: "cron", expr: "0 9 * * 1" },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "summarise the week", origin: "operator" },
      delivery: { mode: "none" },
      state: {},
    };
    const update = async (params: Record<string, unknown>, client: unknown) => {
      const respond = vi.fn();
      await cronHandlers["cron.update"]({
        params,
        respond: respond as never,
        context: {
          cron: { update: updateMock, list: vi.fn(async () => [current]) },
          logGateway: { info: infoMock },
        } as never,
        client: client as never,
        req: { type: "req", id: "req-3", method: "cron.update" },
        isWebchatConnect: () => false,
      });
      return respond;
    };
    const retarget = { id: "job-abc", patch: { sessionTarget: `session:${MAINS_CHAT}` } };

    const refused = await update({ ...retarget, makerSessionKey: "agent:worker:main" }, runtimeBackendClient());
    expect(refused.mock.calls[0]?.[0]).toBe(false);
    expect(updateMock).not.toHaveBeenCalled();

    const taken = await update(retarget, chatUiClient());
    expect(taken.mock.calls[0]?.[0]).toBe(true);
    expect(updateMock).toHaveBeenCalledTimes(1);
  });
});
