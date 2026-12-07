import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { InputProvenance } from "../../sessions/input-provenance.js";

/**
 * T-1207: every non-allowlisted tool — including the six setup/host tools
 * (`providers`, `site_admin`, `voice_setup`, `cli_mirror`, `operator_channel_config`,
 * `hosting`) and `operator_notes` — is gated once at dispatch
 * (`runBeforeToolCallHook` -> `policy/outside-turn-gate.ts`) with the exact
 * sentence `"This isn't available for other people's chats."` and code
 * `outside_turn`, while main's own work keeps them.
 */

vi.mock("../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => undefined,
}));
vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readSessionOrigin: () => undefined,
}));

const TOOLS = ["providers", "site_admin", "voice_setup", "cli_mirror", "operator_channel_config", "hosting"] as const;

let directory = "";
const previous: Record<string, string | undefined> = {};

beforeAll(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "outside-tools-"));
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) {
    previous[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = directory;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(directory, "1p.json");
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify({}));
});

afterAll(() => {
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

// The runtime's own install: the module registers every core tool when it loads.
await import("./core-tools-install.js");
const { coreToolFactories } = await import("../../plugins/core-registrations.js");
const { toToolDefinitions } = await import("../pi-tool-definition-adapter.js");
const { wrapToolWithBeforeToolCallHook } = await import("../pi-tools.before-tool-call.js");
const { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest, scheduledEventProvenance } =
  await import("../turn-origin.js");
const { registerChannelChatOwnerCheck, withSessionPassOnMark } = await import("./policy/inside-session.js");
const { OUTSIDE_TURN_ERROR_CODE, OUTSIDE_TURN_REFUSAL_MESSAGE } = await import("./policy/outside-turn-gate.js");

// The gateway registers the channels' owner lists as it starts: here the one channel chat the operator writes from.
const OPERATOR_DM = "agent:main:telegram:default:direct:1001";
registerChannelChatOwnerCheck((chat) => chat.peerId === "1001");

afterEach(() => {
  resetRunTurnOriginsForTest();
});

type Facts = Parameters<typeof readTurnOrigin>[0];
type AnyTool = Parameters<typeof wrapToolWithBeforeToolCallHook>[0];

let runs = 0;

/** The tool `name` as registered and wrapped for dispatch in a run whose turn has these facts. */
function registeredForDispatch(name: string, facts: Facts | null) {
  const runId = facts ? `run-outside-${(runs += 1)}` : undefined;
  const sessionKey = facts?.sessionKey ?? "agent:main:main";
  if (facts && runId) {
    holdRunTurnOrigin(runId, withSessionPassOnMark(readTurnOrigin(facts), facts.sessionKey), facts.sessionKey);
  }
  const ctx = {
    agentId: "main",
    sessionKey,
    workspaceDir: directory,
    sandboxed: false,
    ...(runId ? { runId } : {}),
  };
  for (const factory of coreToolFactories()) {
    let built: unknown;
    try {
      built = (factory as (c: unknown) => unknown)(ctx);
    } catch {
      continue;
    }
    if (built && typeof built === "object" && (built as AnyTool).name === name) {
      const wrapped = wrapToolWithBeforeToolCallHook(built as AnyTool, {
        agentId: "main",
        sessionKey,
        ...(runId ? { runId } : {}),
        enforceOutsideTurnGate: true,
      });
      return toToolDefinitions([wrapped])[0];
    }
  }
  throw new Error(`${name} is not registered as a core tool`);
}

const NO_CTX = undefined as unknown as Parameters<ReturnType<typeof toToolDefinitions>[number]["execute"]>[4];

/** What dispatch answered. A call the gate let through is not run to the end: its action is one no tool has. */
async function answer(name: string, facts: Facts | null): Promise<Record<string, unknown> | undefined> {
  const def = registeredForDispatch(name, facts);
  const result = (await def.execute("call-1", { action: "zz-no-such-action" }, undefined, undefined, NO_CTX)) as {
    details?: Record<string, unknown>;
  };
  return result?.details;
}

/** The outside-turn refusal's words, when the dispatch gate refused the call. */
async function refused(name: string, facts: Facts | null): Promise<{ code?: unknown; message?: unknown } | undefined> {
  const details = await answer(name, facts);
  if (details?.code === OUTSIDE_TURN_ERROR_CODE) {
    return { code: details.code, message: details.error };
  }
  return undefined;
}

const OPERATOR_STAMP = { origin: "operator" } as const;

const REFUSED: Record<string, Facts | null> = {
  "a channel contact's DM in its own chat": {
    sessionKey: "agent:main:telegram:default:direct:4455",
    messageProvider: "telegram",
    senderIsOwner: false,
  },
  "a channel contact's DM on a main whose DMs share the main chat (dmScope main)": {
    sessionKey: "agent:main:main",
    messageProvider: "telegram",
    senderIsOwner: false,
  },
  "a group member's message": {
    sessionKey: "agent:main:telegram:default:group:-1004455",
    messageProvider: "telegram",
    senderIsOwner: false,
  },
  "a scheduled job whose maker is unknown": {
    sessionKey: "agent:main:cron:job-unknown",
    trigger: "cron",
    senderIsOwner: true,
    messageOrigin: "cron",
    inputProvenance: {
      kind: "internal_system",
      sourceChannel: "cron",
      sourceTool: "cron.isolated_agent",
      origin: "cron",
    } as InputProvenance,
  },
  "a webhook's run": {
    sessionKey: "agent:main:hook:inbound-1",
    trigger: "cron",
    senderIsOwner: true,
    messageOrigin: "hook",
    inputProvenance: {
      kind: "internal_system",
      sourceChannel: "hook",
      sourceTool: "gateway.hooks.agent",
      origin: "hook",
    } as InputProvenance,
  },
  "an unowned call with no run": null,
};

const KEPT: Record<string, Facts> = {
  "the operator's own channel DM (on the channel's owner list)": {
    sessionKey: OPERATOR_DM,
    messageProvider: "telegram",
    senderIsOwner: true,
    ownerAuthoritySource: "connection",
  },
  "the operator's web chat": {
    sessionKey: "agent:main:main",
    messageProvider: "webchat",
    senderIsOwner: true,
    ownerAuthoritySource: "connection",
  },
  "a teammate's message into a fresh main chat, sent from an operator turn": {
    sessionKey: "agent:main:fresh-from-teammate",
    senderIsOwner: false,
    inputProvenance: {
      kind: "inter_session",
      sourceSessionKey: "agent:arc-manager:main",
      sourceTool: "teammate",
      ...OPERATOR_STAMP,
    } as InputProvenance,
  },
  "a scheduled job the operator made": {
    sessionKey: "agent:main:cron:job-operator",
    trigger: "cron",
    senderIsOwner: true,
    messageOrigin: "operator",
    inputProvenance: {
      kind: "internal_system",
      sourceChannel: "cron",
      sourceTool: "cron.isolated_agent",
      ...OPERATOR_STAMP,
    } as InputProvenance,
  },
  "a heartbeat an operator-made job's event woke": {
    sessionKey: "agent:main:main",
    trigger: "heartbeat",
    senderIsOwner: false,
    inputProvenance: scheduledEventProvenance([{ origin: "operator" }]),
  },
};

describe("dispatch gate refuses outside turns on setup, channel-config, host and notes tools", () => {
  for (const [label, facts] of Object.entries(REFUSED)) {
    for (const name of [...TOOLS, "operator_notes"] as const) {
      it(`${name}: refused for ${label}`, async () => {
        const verdict = await refused(name, facts);
        expect(verdict).toEqual({
          code: OUTSIDE_TURN_ERROR_CODE,
          message: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });
      });
    }
  }

  it("refuses the operator's own message in a contact's chat, whose turn holds the contact's words", async () => {
    const runId = "run-outside-operator-in-contact-chat";
    holdRunTurnOrigin(runId, { origin: "operator", passedOn: false, sessionRefused: true });
    const inner = vi.fn(async () => ({ content: [], details: { status: "ok" } }));
    const wrapped = wrapToolWithBeforeToolCallHook(
      {
        name: "providers",
        label: "providers",
        description: "",
        parameters: {},
        execute: inner,
      } as unknown as AnyTool,
      { agentId: "main", sessionKey: "agent:main:telegram:default:direct:4455", runId },
    );
    const def = toToolDefinitions([wrapped])[0];
    const result = (await def.execute("c", {}, undefined, undefined, NO_CTX)) as {
      details?: { code?: unknown; error?: unknown };
    };
    expect(result.details?.code).toBe(OUTSIDE_TURN_ERROR_CODE);
    expect(result.details?.error).toBe(OUTSIDE_TURN_REFUSAL_MESSAGE);
    expect(inner).not.toHaveBeenCalled();
  });
});

describe("main's own work keeps them", () => {
  for (const [label, facts] of Object.entries(KEPT)) {
    for (const name of TOOLS) {
      it(`${name}: kept for ${label}`, async () => {
        expect(await refused(name, facts)).toBeUndefined();
      });
    }
  }
});
