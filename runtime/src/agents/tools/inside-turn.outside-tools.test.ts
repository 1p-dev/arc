import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { InputProvenance } from "../../sessions/input-provenance.js";

/**
 * T-1207: a channel contact's DM reached `providers`, `site_admin`, `voice_setup`, `operator_channel_config` and
 * `cli_mirror` on main, none of
 * them owner-only and none checking the turn. They now refuse a turn from outside, by its origin, where they are
 * registered (`core-tools-install.ts`, `refuseOutsideTurns` in `inside-turn.ts`), and keep working for main's own
 * work: the operator's web chat, a teammate's message into a fresh main chat, a job the operator made, and a
 * heartbeat such a job woke.
 *
 * This drives the real registration list, and each turn's origin is read from its facts as `runEmbeddedPiAgent`
 * reads it (`readTurnOrigin`), then held for the run as the runner holds it. The refused cases are red at main 75e3a94913,
 * where every call went through; the kept cases pin that the gate leaves main's own turns alone.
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
const { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest, scheduledEventProvenance } =
  await import("../turn-origin.js");
const { OUTSIDE_TURN_WHO } = await import("./inside-turn.js");
const { registerChannelChatOwnerCheck, withSessionPassOnMark } = await import("./policy/inside-session.js");

// The gateway registers the channels' owner lists as it starts: here the one channel chat the operator writes from.
const OPERATOR_DM = "agent:main:telegram:default:direct:1001";
registerChannelChatOwnerCheck((chat) => chat.peerId === "1001");

afterEach(() => {
  resetRunTurnOriginsForTest();
});

type Facts = Parameters<typeof readTurnOrigin>[0];
type Built = { name: string; execute: (id: string, params: Record<string, unknown>) => Promise<unknown> };

let runs = 0;

/** The tool `name` as registered, built for a run whose turn has these facts. */
function registered(name: string, facts: Facts | null): Built {
  const runId = facts ? `run-outside-${(runs += 1)}` : undefined;
  if (facts && runId) {
    // As the runner holds it (`pi-embedded-runner/run.ts:476`): the origin, marked when its chat may not pass it on.
    holdRunTurnOrigin(runId, withSessionPassOnMark(readTurnOrigin(facts), facts.sessionKey), facts.sessionKey);
  }
  const ctx = {
    agentId: "main",
    sessionKey: facts?.sessionKey ?? "agent:main:main",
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
    if (built && typeof built === "object" && (built as Built).name === name) {
      return built as Built;
    }
  }
  throw new Error(`${name} is not registered as a core tool`);
}

/** What the call answered. A call the gate let through is not run to the end: its action is one no tool has. */
async function answer(name: string, facts: Facts | null): Promise<Record<string, unknown> | undefined> {
  const tool = registered(name, facts);
  let result: unknown;
  try {
    result = await tool.execute("call-1", { action: "zz-no-such-action" });
  } catch {
    return undefined;
  }
  const typed = result as { details?: Record<string, unknown> } & Record<string, unknown>;
  return typed?.details ?? typed;
}

/** The outside-turn refusal's words, when the gate refused the call. */
async function refused(name: string, facts: Facts | null): Promise<string | undefined> {
  const details = await answer(name, facts);
  return details?.error === "outside_turn" ? String(details.message) : undefined;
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
  // `cron/isolated-agent/run.ts:840-841`: a job with no maker stamp runs as "cron", its own, which is outside. Its run
  // still holds the owner flag (`:878`), which is why the owner-only list let it through.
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
  // `gateway/server/hooks.ts:152`: a webhook runs as a job with the owner flag, stamped "hook".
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
  "a call with no run (the HTTP /tools/invoke route)": null,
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

describe("the operator's setup tools, operator_channel_config and cli_mirror refuse a turn from outside", () => {
  for (const [label, facts] of Object.entries(REFUSED)) {
    for (const name of TOOLS) {
      it(`${name}: refused for ${label}`, async () => {
        const message = await refused(name, facts);
        expect(message).toBeDefined();
        expect(message).toContain(OUTSIDE_TURN_WHO);
        expect(message).toContain(`so it cannot use ${name}`);
        expect(message).toContain("Nothing was done.");
      });
    }
  }

  it("refuses the operator's own message in a contact's chat, whose turn holds the contact's words", async () => {
    const runId = "run-outside-operator-in-contact-chat";
    holdRunTurnOrigin(runId, { origin: "operator", passedOn: false, sessionRefused: true });
    const { refuseOutsideTurns } = await import("./inside-turn.js");
    const inner = vi.fn(async () => ({ content: [], details: { status: "ok" } }));
    const execute = inner as (id: string, params: Record<string, unknown>) => Promise<unknown>;
    const tool = refuseOutsideTurns({ name: "providers", execute }, runId);
    const result = (await tool.execute("c", {})) as { details?: { error?: unknown } };
    expect(result.details?.error).toBe("outside_turn");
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

/**
 * operator_notes keeps its own gate, the one notification_modes has (`operator/card-tool-access.ts`): a contact's, a
 * group's, another instance's or a hook's turn is refused. Unlike the tools above it lets a job of unknown maker and
 * a run with no origin read and write the card (the lead's call for tonight).
 */
describe("operator_notes refuses a contact's, a group's and a hook's turn", () => {
  const card = async (facts: Facts | null) => {
    const details = await answer("operator_notes", facts);
    return details?.error === "access_denied" ? String(details.message) : undefined;
  };
  for (const label of [
    "a channel contact's DM in its own chat",
    "a channel contact's DM on a main whose DMs share the main chat (dmScope main)",
    "a group member's message",
    "a webhook's run",
  ]) {
    it(`refused for ${label}`, async () => {
      expect(await card(REFUSED[label] ?? null)).toMatch(/^The operator's notes are not available on an outside turn/);
    });
  }
  for (const [label, facts] of Object.entries(KEPT)) {
    it(`kept for ${label}`, async () => {
      expect(await card(facts)).toBeUndefined();
    });
  }
});
