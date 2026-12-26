import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { loadSessionEntry } from "../../gateway/session-utils.js";
import { applySessionsPatchToStore } from "../../gateway/sessions-patch.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-events.js";
import { peekSystemEvents, resetSystemEventsForTest } from "../../infra/system-events.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { prepareCheckedToolArguments } from "./tool-arguments.js";

/**
 * The `compaction` tool end to end on a real (tiny) store: an agent reads and
 * changes its own session's compaction settings and those of the sessions
 * below it, through the real `sessions.patch` and `sessions.compaction.get`
 * handlers, and nothing else (session-compaction-strategies, task 5.2). The
 * tree is the stored links, as the authority check reads them.
 */

const callGatewayMock = vi.hoisted(() => vi.fn());
vi.mock("../../gateway/call.js", () => ({ callGateway: (opts: unknown) => callGatewayMock(opts) }));

const { createCompactionTool, COMPACTION_TOOL_NAME } = await import("./compaction-tool.js");
const { sessionsHandlers } = await import("../../gateway/server-methods/sessions.js");
const { sessionsCompactionHandlers } = await import("../../gateway/server-methods/sessions-compaction.js");
const { getDefaultConfig, getEffectiveToolsConfig } = await import("../prompt-config/config.js");
const { TOOLS_ANY_ACTIVE } = await import("./policy/agent-tool-groups.js");
const { SANDBOX_BUILTINS, SUPPORT_TOOLS } = await import("./policy/agent-groups-access.js");

const MAIN = "agent:main:main";
const MANAGER = "agent:main:subagent:manager";
const WORKER = "agent:worker:subagent:worker-1";
const SIBLING = "agent:main:subagent:sibling";
const HARNESS = "agent:main:acp:harness-1";
/** A helper a channel contact's turn started: its row records that origin. */
const CONTACT_HELPER = "agent:main:subagent:contact-helper";
const DM = "agent:main:telegram:default:direct:4242";

let tempRoot = "";
let previousStateDir: string | undefined;
let cfg: PlayerOneConfig;
const runs: string[] = [];

function seed(stateDir: string, agentId: string, rows: Record<string, Partial<SessionEntry>>): void {
  const dir = path.join(stateDir, "agents", agentId, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify(rows), "utf8");
}

type GatewayRequest = { method: string; params: Record<string, unknown> };

/** The gateway's own handlers, answering as `callGateway` would: the payload, or a thrown refusal with its code. */
async function realGateway(request: GatewayRequest): Promise<unknown> {
  const handler =
    request.method === "sessions.patch"
      ? sessionsHandlers["sessions.patch"]
      : request.method === "sessions.compaction.get"
        ? sessionsCompactionHandlers["sessions.compaction.get"]
        : undefined;
  if (!handler) {
    throw new Error(`unexpected gateway method ${request.method}`);
  }
  let answer: { ok: boolean; payload?: unknown; error?: { code?: string; message?: string } } | undefined;
  await handler({
    req: { id: "compaction-tool-test" } as never,
    params: request.params,
    respond: (ok, payload, error) => {
      answer = { ok, payload, error };
    },
    context: {
      loadGatewayModelCatalog: async () => [],
      getSessionEventSubscriberConnIds: () => new Set<string>(),
      broadcastToConnIds: () => {},
    } as never,
    client: null,
    isWebchatConnect: () => false,
  });
  if (!answer?.ok) {
    throw Object.assign(new Error(answer?.error?.message ?? "gateway request failed"), {
      gatewayCode: answer?.error?.code,
    });
  }
  return answer.payload;
}

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "compaction-tool-")));
  const stateDir = path.join(tempRoot, "state");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  cfg = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: {
      defaults: { compaction: { mode: "safeguard" } },
      list: [{ id: "main", default: true }, { id: "worker" }],
    },
  } as PlayerOneConfig;
  seed(stateDir, "main", {
    [MAIN]: { sessionId: "s-main", updatedAt: 1, ownerAuthority: true },
    [MANAGER]: {
      sessionId: "s-manager",
      updatedAt: 1,
      spawnedBy: MAIN,
      messageOrigin: "operator",
      label: "lead",
      subagentRole: "orchestrator",
      subagentControlScope: "children",
    } as Partial<SessionEntry>,
    [SIBLING]: {
      sessionId: "s-sibling",
      updatedAt: 1,
      spawnedBy: MAIN,
      messageOrigin: "operator",
      label: "other-lead",
    },
    [HARNESS]: { sessionId: "s-harness", updatedAt: 1, spawnedBy: MANAGER, messageOrigin: "operator" },
    [DM]: { sessionId: "s-dm", updatedAt: 1 },
    [CONTACT_HELPER]: { sessionId: "s-contact-helper", updatedAt: 1, spawnedBy: MAIN, messageOrigin: "contact" },
  });
  seed(stateDir, "worker", {
    [WORKER]: {
      sessionId: "s-worker",
      updatedAt: 1,
      spawnedBy: MANAGER,
      messageOrigin: "operator",
      label: "release-writer",
      subagentRole: "leaf",
      subagentControlScope: "none",
    } as Partial<SessionEntry>,
  });
  clearConfigCache();
  await writeConfigFile(cfg);
  clearConfigCache();
  resetSystemEventsForTest();
  callGatewayMock.mockReset();
  callGatewayMock.mockImplementation(realGateway);
});

afterEach(() => {
  for (const runId of runs.splice(0)) {
    clearAgentRunContext(runId);
  }
  resetRunTurnOriginsForTest();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  clearConfigCache();
  resetSystemEventsForTest();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

type Turn = {
  senderIsOwner?: boolean;
  ownerAuthoritySource?: "connection" | "session-stamp" | "owner-turn";
  sandboxed?: boolean;
  provenance?: InputProvenance;
  /** The stamp a run with no provenance carries (a scheduled run's, a webhook's). */
  messageOrigin?: "cron" | "hook" | "operator";
};

/** The operator typing in the chat, unless a case says otherwise. */
const OPERATOR: Turn = { senderIsOwner: true, ownerAuthoritySource: "connection" };
const TIMER: Turn = { senderIsOwner: false, provenance: { kind: "internal_system" } };

async function call(sessionKey: string, args: Record<string, unknown>, turn: Turn = OPERATOR) {
  const runId = `run-${runs.length}-${Math.random().toString(16).slice(2)}`;
  runs.push(runId);
  registerAgentRunContext(runId, { sessionKey, ...(turn.provenance ? { inputProvenance: turn.provenance } : {}) });
  // The origin the run holds, read as `runEmbeddedPiAgent` reads it.
  holdRunTurnOrigin(
    runId,
    readTurnOrigin({
      sessionKey,
      inputProvenance: turn.provenance,
      messageOrigin: turn.messageOrigin,
      senderIsOwner: turn.senderIsOwner,
      ownerAuthoritySource: turn.ownerAuthoritySource,
    }),
  );
  const { messageOrigin: _stamp, ...facts } = turn;
  const tool = createCompactionTool({ sessionKey, sandboxed: false, ...facts, runId, config: cfg });
  const result = await tool.execute("call", args);
  return result.details as Record<string, any>;
}

const row = (key: string) => loadSessionEntry(key).entry;
const patchCalls = () =>
  callGatewayMock.mock.calls.map(([request]) => request as GatewayRequest).filter((r) => r.method === "sessions.patch");

/** What sessions.patch's own applier says about a compaction value. */
async function patchRefusal(compaction: unknown): Promise<string> {
  const key = "agent:main:chat:probe";
  const applied = await applySessionsPatchToStore({
    cfg: {} as PlayerOneConfig,
    store: { [key]: { sessionId: "s-probe", updatedAt: 1 } },
    storeKey: key,
    patch: { key, compaction } as never,
  });
  if (applied.ok) {
    throw new Error("the patch accepted the value");
  }
  return applied.error.message;
}

describe("its own session", () => {
  it("an agent changes its own session's trigger and reads it back", async () => {
    const set = await call(MAIN, { action: "set", triggerPercent: 50 });

    expect(set).toMatchObject({ status: "ok", action: "set", sessionKey: MAIN, stored: { trigger: { percent: 50 } } });
    expect(set.effective).toMatchObject({ trigger: { percent: 50 }, source: { trigger: "session" } });
    expect(row(MAIN)?.compaction).toEqual({ trigger: { percent: 50 } });

    const read = await call(MAIN, { action: "read" });
    expect(read).toMatchObject({
      status: "ok",
      action: "read",
      sessionKey: MAIN,
      stored: { trigger: { percent: 50 } },
    });
    expect(read.effective).toMatchObject({ trigger: { percent: 50 }, source: { trigger: "session" } });
    // The read the modal shows: the defaults beside the values in force, and idle's answer.
    expect(read.defaults).toMatchObject({ trigger: { percent: 95 }, source: { trigger: "default" } });
    expect(read.idle).toHaveProperty("applies");
  });

  it("writes through sessions.patch as the agent's, and the session is told", async () => {
    await call(MAIN, { action: "set", idleEnabled: true, idlePercent: 30 });

    expect(patchCalls().map((request) => request.params)).toEqual([
      { key: MAIN, compaction: { idle: { enabled: true, percent: 30 } }, initiatedBy: "agent" },
    ]);
    expect(peekSystemEvents(MAIN).join("\n")).toContain("Compaction settings changed by the agent");
  });

  it("set keeps the fields it does not name, and clear puts the named ones, then all, back to the default", async () => {
    await call(MAIN, { action: "set", trigger: "full", summaryPercent: 20 });
    await call(MAIN, { action: "set", idleEnabled: true });
    expect(row(MAIN)?.compaction).toEqual({ trigger: "full", summary: { percent: 20 }, idle: { enabled: true } });

    const cleared = await call(MAIN, { action: "clear", fields: ["trigger"] });
    expect(cleared.stored).toEqual({ summary: { percent: 20 }, idle: { enabled: true } });
    expect(cleared.effective.source.trigger).toBe("default");

    const all = await call(MAIN, { action: "clear" });
    expect(all).toMatchObject({ status: "ok", action: "clear", sessionKey: MAIN });
    expect(all).not.toHaveProperty("stored");
    expect(row(MAIN)).not.toHaveProperty("compaction");
  });
});

describe("a session below it", () => {
  it("a manager changes the settings of a sub-agent it created, which is told", async () => {
    const result = await call(MANAGER, { action: "set", target: WORKER, idleEnabled: true }, TIMER);

    expect(result).toMatchObject({ status: "ok", sessionKey: WORKER, stored: { idle: { enabled: true } } });
    expect(row(WORKER)?.compaction).toEqual({ idle: { enabled: true } });
    expect(row(MANAGER)).not.toHaveProperty("compaction");
    expect(peekSystemEvents(WORKER).join("\n")).toContain("Compaction settings changed by the agent");
  });

  it("reaches further down: the main chat changes the worker its manager started", async () => {
    const result = await call(MAIN, { action: "set", target: WORKER, triggerPercent: 70 });

    expect(result).toMatchObject({ status: "ok", sessionKey: WORKER });
    expect(row(WORKER)?.compaction).toEqual({ trigger: { percent: 70 } });
  });

  it("reads a session below it", async () => {
    await call(MANAGER, { action: "set", target: WORKER, trigger: "full" }, TIMER);

    const read = await call(MANAGER, { action: "read", target: WORKER }, TIMER);
    expect(read).toMatchObject({ status: "ok", sessionKey: WORKER, stored: { trigger: "full" } });
  });
});

describe("whom it may not act on", () => {
  const outside = (named: string) => expect.stringMatching(new RegExp(`^No session below you is ${named}:`));

  it.each([
    ["a session beside it", MANAGER, SIBLING],
    ["its own parent, which a sub-agent may not raise", MANAGER, MAIN],
    ["a chat in no tree of its", MANAGER, DM],
    ["another root chat, from the top of a tree", MAIN, DM],
  ])("refuses %s and changes nothing", async (_case, caller, target) => {
    const before = row(target)?.compaction;
    const result = await call(caller, { action: "set", target, triggerPercent: 10 }, TIMER);

    expect(result).toMatchObject({ status: "forbidden", error: outside(target) });
    expect(patchCalls()).toEqual([]);
    expect(row(target)?.compaction).toEqual(before);
  });

  it("refuses to read a session outside its tree", async () => {
    const result = await call(MANAGER, { action: "read", target: SIBLING }, TIMER);

    expect(result).toMatchObject({ status: "forbidden", error: outside(SIBLING) });
    expect(callGatewayMock).not.toHaveBeenCalled();
  });

  it("answers a session that does not exist as it answers one outside its tree", async () => {
    const missing = await call(MANAGER, { action: "read", target: "agent:main:subagent:nobody" }, TIMER);
    const beside = await call(MANAGER, { action: "read", target: SIBLING }, TIMER);

    expect(missing.error.replace("agent:main:subagent:nobody", "<named>")).toBe(
      beside.error.replace(SIBLING, "<named>"),
    );
  });

  it("a leaf sub-agent acts on its own session only", async () => {
    const other = await call(WORKER, { action: "set", target: MANAGER, triggerPercent: 99 }, TIMER);
    expect(other).toMatchObject({ status: "forbidden" });
    expect(row(MANAGER)).not.toHaveProperty("compaction");

    const own = await call(WORKER, { action: "set", triggerPercent: 60 }, TIMER);
    expect(own).toMatchObject({ status: "ok", sessionKey: WORKER });
  });

  it("refuses a coding-harness session below it, which compacts its own context", async () => {
    const result = await call(MANAGER, { action: "set", target: HARNESS, idleEnabled: true }, TIMER);

    expect(result).toMatchObject({ status: "forbidden" });
    expect(result.error).toContain("coding-harness");
    expect(patchCalls()).toEqual([]);
  });
});

describe("which turns may use it", () => {
  it("says a hook, and a scheduled job set by one or by nobody known, is outside, and what the operator set acts as them", async () => {
    // A scheduled job's run carries its creator's origin; `cron` is one whose creator is unknown.
    for (const messageOrigin of ["cron", "hook"] as const) {
      const result = await call(MAIN, { action: "read" }, { senderIsOwner: true, messageOrigin });

      expect(result).toMatchObject({ status: "forbidden" });
      expect(result.error).toContain(
        "a hook or an app on the API, a scheduled job one of them set or whose creator is unknown",
      );
      expect(result.error).toContain(
        "a timer, a scheduled job or a teammate's message that one of them set or sent acts as that turn",
      );
      expect(result.error).not.toContain("a scheduled run");
    }
  });

  it("lets a scheduled job the operator's turn set act as that turn", async () => {
    const result = await call(MAIN, { action: "read" }, { senderIsOwner: true, messageOrigin: "operator" });
    expect(result).not.toMatchObject({ status: "forbidden" });
  });

  // Kept as pins keeps them: these turns are not the installation's own, and the settings decide what a session costs.
  it.each([
    ["a channel contact's turn", DM, { senderIsOwner: false }],
    ["a hook or cron run, which carries the owner flag with no resolver behind it", MAIN, { senderIsOwner: true }],
    [
      "an app on the HTTP API",
      MAIN,
      {
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        provenance: { kind: "external_user", sourceChannel: "openai-http" },
      },
    ],
    ["a remote peer's turn", MAIN, { senderIsOwner: false, provenance: { kind: "remote_peer" } }],
    ["a chat another instance opened", "agent:main:a2a:peer-chat", OPERATOR],
    ["a sandboxed session", MANAGER, { ...TIMER, sandboxed: true }],
  ] as Array<[string, string, Turn]>)("refuses an outside-facing turn: %s", async (_case, key, turn) => {
    const before = row(key)?.compaction;
    for (const args of [{ action: "set", trigger: "full" }, { action: "read" }]) {
      expect(await call(key, args, turn)).toMatchObject({ status: "forbidden" });
    }
    expect(callGatewayMock).not.toHaveBeenCalled();
    expect(row(key)?.compaction).toEqual(before);
  });

  it("refuses a tool built without its run's facts (the /tools/invoke path)", async () => {
    const tool = createCompactionTool({ sessionKey: MAIN, config: cfg });
    const result = await tool.execute("call", { action: "set", trigger: "full" });

    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(callGatewayMock).not.toHaveBeenCalled();
  });

  it.each([
    ["a timer", TIMER],
    [
      "a teammate's message an operator's turn sent on",
      { senderIsOwner: false, provenance: { kind: "inter_session", origin: "operator" } },
    ],
    ["the operator", OPERATOR],
  ] as Array<[string, Turn]>)("lets a turn from inside change settings: %s", async (_case, turn) => {
    expect(await call(MAIN, { action: "set", trigger: "full" }, turn)).toMatchObject({ status: "ok" });
  });

  // One origin per message, carried across every session the work passed
  // through (`sessions/message-origin.ts`): a turn descended from an outside
  // turn is outside, wherever it lands.
  it.each([
    [
      "a teammate's message a contact's turn sent on",
      MAIN,
      { senderIsOwner: false, provenance: { kind: "inter_session", origin: "contact" } },
    ],
    [
      "an announce from a helper a hook's run started",
      MAIN,
      { senderIsOwner: false, provenance: { kind: "inter_session", origin: "hook" } },
    ],
    [
      "a message from another session that carries no origin",
      MAIN,
      { senderIsOwner: false, provenance: { kind: "inter_session" } },
    ],
    ["a timer in a helper a contact's turn started", CONTACT_HELPER, TIMER],
    [
      "the operator's steer into a helper a contact's turn started",
      CONTACT_HELPER,
      { senderIsOwner: false, provenance: { kind: "inter_session", origin: "operator" } },
    ],
  ] as Array<[string, string, Turn]>)("refuses a turn descended from outside: %s", async (_case, key, turn) => {
    const before = row(key)?.compaction;
    expect(await call(key, { action: "set", trigger: "full" }, turn)).toMatchObject({ status: "forbidden" });
    expect(row(key)?.compaction).toEqual(before);
    expect(callGatewayMock).not.toHaveBeenCalled();
  });
});

describe("the values", () => {
  // Each flat field beside the stored shape sessions.patch is given for it.
  it.each([
    ["a trigger below its range", { triggerPercent: 0 }, { trigger: { percent: 0 } }],
    ["a trigger above its range", { triggerPercent: 101 }, { trigger: { percent: 101 } }],
    ["a trigger that is neither form", { trigger: "half" }, { trigger: "half" }],
    ["a summary of no tokens", { summaryTokens: 0 }, { summary: { tokens: 0 } }],
    ["a summary past half the window", { summaryPercent: 51 }, { summary: { percent: 51 } }],
    ["an idle percent below its range", { idlePercent: 0 }, { idle: { percent: 0 } }],
    ["an idle switch that is not a boolean", { idleEnabled: "maybe" }, { idle: { enabled: "maybe" } }],
  ])("refuses %s with the message the patch gives, and writes nothing", async (_case, fields, stored) => {
    const result = await call(MAIN, { action: "set", ...fields });

    expect(result).toEqual({ status: "error", error: `${await patchRefusal(stored)}. Nothing was changed.` });
    expect(patchCalls()).toEqual([]);
    expect(row(MAIN)).not.toHaveProperty("compaction");
  });

  it.each([
    ["the trigger", { trigger: "full", triggerPercent: 50 }],
    ["the summary", { summaryTokens: 5_000, summaryPercent: 10 }],
  ])("refuses %s given in both its forms", async (_case, fields) => {
    const result = await call(MAIN, { action: "set", ...fields });

    expect(result).toMatchObject({ status: "error", error: expect.stringContaining("not both") });
    expect(patchCalls()).toEqual([]);
  });

  it("set needs a value, clear takes none, and each says so", async () => {
    expect(await call(MAIN, { action: "set" })).toMatchObject({ status: "error" });
    expect(await call(MAIN, { action: "set", fields: ["idle"] })).toMatchObject({ status: "error" });
    expect(await call(MAIN, { action: "clear", trigger: "full" })).toMatchObject({ status: "error" });
    expect(await call(MAIN, { action: "clear", idleEnabled: true })).toMatchObject({ status: "error" });
    expect(await call(MAIN, { action: "clear", fields: ["window"] })).toMatchObject({ status: "error" });
    expect(patchCalls()).toEqual([]);
  });
});

/**
 * The forms models really send, through the path a model's call takes: the
 * runtime's argument check with the tool's own preparation
 * (`prepareCheckedToolArguments`), then the runner's schema check
 * (`validateToolArguments`), then the tool. Arc's live check (roll 35): with
 * `trigger` untyped, Haiku and Sonnet sent `"{\"percent\": 50}"` and were
 * refused five times between them.
 */
describe("the forms models send", () => {
  async function callAsModel(args: Record<string, unknown>, options: { ownPreparation?: boolean } = {}) {
    const runId = `run-model-${runs.length}`;
    runs.push(runId);
    registerAgentRunContext(runId, { sessionKey: MAIN });
    holdRunTurnOrigin(runId, readTurnOrigin({ sessionKey: MAIN, ...OPERATOR }));
    const built = createCompactionTool({ sessionKey: MAIN, sandboxed: false, ...OPERATOR, runId, config: cfg });
    const tool = options.ownPreparation === false ? { ...built, prepareArguments: undefined } : built;
    const prepared = prepareCheckedToolArguments(tool, args) as Record<string, unknown>;
    const validated = validateToolArguments(
      { name: tool.name, description: tool.description, parameters: tool.parameters as never },
      { type: "toolCall", id: "call", name: tool.name, arguments: prepared },
    );
    return (await tool.execute("call", validated)).details as Record<string, any>;
  }

  it.each([
    [
      "Arc's call, word for word: the trigger as JSON text",
      { trigger: '{"percent": 50}' },
      { trigger: { percent: 50 } },
    ],
    [
      "the nested shape as objects",
      { trigger: { percent: 60 }, summary: { tokens: 8_000 }, idle: { enabled: true, percent: 30 } },
      { trigger: { percent: 60 }, summary: { tokens: 8_000 }, idle: { enabled: true, percent: 30 } },
    ],
    [
      "the nested shape as JSON text",
      { summary: '{"percent": 20}', idle: '{"enabled": true}' },
      { summary: { percent: 20 }, idle: { enabled: true } },
    ],
    [
      "numbers and a switch sent as text",
      { triggerPercent: "50", summaryTokens: "8000", idleEnabled: "true", idlePercent: "30%" },
      { trigger: { percent: 50 }, summary: { tokens: 8_000 }, idle: { enabled: true, percent: 30 } },
    ],
    [
      "the typed fields",
      { triggerPercent: 50, summaryTokens: 8_000, idleEnabled: true, idlePercent: 30 },
      { trigger: { percent: 50 }, summary: { tokens: 8_000 }, idle: { enabled: true, percent: 30 } },
    ],
    ["the trigger when full", { trigger: "full" }, { trigger: "full" }],
  ])("takes %s", async (_case, fields, stored) => {
    const result = await callAsModel({ action: "set", ...fields });

    expect(result).toMatchObject({ status: "ok", stored });
    expect(row(MAIN)?.compaction).toEqual(stored);
  });

  // The runtime reads numbers and switches sent as text for every tool
  // (`tool-argument-coercion.ts`), so these need nothing of the tool's own.
  it.each([
    [
      "numbers and a switch sent as text",
      { triggerPercent: "50", summaryTokens: "8000", idleEnabled: "TRUE", idlePercent: "30" },
      { trigger: { percent: 50 }, summary: { tokens: 8_000 }, idle: { enabled: true, percent: 30 } },
    ],
    [
      "a percent of the summary and a switch off",
      { summaryPercent: " 20 ", idleEnabled: "false" },
      { summary: { percent: 20 }, idle: { enabled: false } },
    ],
  ])("takes %s through the runtime's own reading, without the tool's preparation", async (_case, fields, stored) => {
    const result = await callAsModel({ action: "set", ...fields }, { ownPreparation: false });

    expect(result).toMatchObject({ status: "ok", stored });
    expect(row(MAIN)?.compaction).toEqual(stored);
  });

  it.each([
    ["a trigger that is neither form", { trigger: "half" }, /trigger/],
    ["a percent out of range", { triggerPercent: 500 }, /triggerPercent/],
    ["a nested shape it cannot read", { summary: { size: 5 } }, /summary/],
  ])("refuses %s before the tool runs, naming the field", async (_case, fields, named) => {
    await expect(callAsModel({ action: "set", ...fields })).rejects.toThrow(named);
    expect(patchCalls()).toEqual([]);
  });
});

describe("a write the gateway did not confirm", () => {
  it("says the settings may be saved and what to do, never that nothing was changed", async () => {
    callGatewayMock.mockImplementation(async (request: GatewayRequest) => {
      await realGateway(request);
      throw new Error("gateway timeout after 10000ms");
    });
    const result = await call(MAIN, { action: "set", triggerPercent: 35 });
    expect(result.status).toBe("error");
    expect(result.error).toContain("may or may not be saved");
    expect(result.error).toContain("action=read");
    expect(result.error).not.toContain("Nothing was changed");
    // The case it is for: the write had landed.
    expect(row(MAIN)?.compaction).toBeDefined();
  });
});

describe("the tool's place and size", () => {
  // Every session that loads the tool pays for this text on every call, so it stays short:
  // 1,472 characters with three nested fields, and 1,737 with the six flat fields models fill
  // correctly (Arc's live check, roll 35) and the pointer to its guide. The guide carries the rest.
  it("sends the model at most 1,800 characters of description, the tool's and its parameters' together", () => {
    const tool = createCompactionTool({ sessionKey: MAIN });
    const props = (tool.parameters as { properties: Record<string, { description?: string }> }).properties;
    const total = Object.values(props).reduce(
      (sum, prop) => sum + (prop.description?.length ?? 0),
      tool.description.length,
    );
    expect(total).toBeLessThanOrEqual(1800);
  });

  it("has a schema with no union anywhere, which some providers refuse", () => {
    const tool = createCompactionTool({ sessionKey: MAIN });
    const text = JSON.stringify(tool.parameters);
    for (const keyword of ['"anyOf"', '"oneOf"', '"allOf"']) {
      expect(text).not.toContain(keyword);
    }
  });

  it("is loadable by every active agent, and never given to a sandboxed or support agent", () => {
    expect(TOOLS_ANY_ACTIVE).toContain(COMPACTION_TOOL_NAME);
    expect(SANDBOX_BUILTINS).not.toContain(COMPACTION_TOOL_NAME);
    expect(SUPPORT_TOOLS).not.toContain(COMPACTION_TOOL_NAME);
  });

  it.each(["main", "coordinator", "worker", "engram", "passthrough", "sandbox"] as const)(
    "is neither force-loaded nor hinted for a %s agent",
    (role) => {
      const tools = getEffectiveToolsConfig(getDefaultConfig(role), role, role === "sandbox");
      expect(tools.forceLoaded).not.toContain(COMPACTION_TOOL_NAME);
      expect(tools.hinted).not.toContain(COMPACTION_TOOL_NAME);
    },
  );
});
