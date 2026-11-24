import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { clearAgentRunContext, registerAgentRunContext, type AgentRunContext } from "../../infra/agent-events.js";
import type { PlayerOnePluginToolContext } from "../../plugins/types.js";

/**
 * Who may pin, through the tool as production builds it: the core install's
 * own registration of `pins`, called with the plugin tool context a run hands
 * it, the run context each ingress registers and the origin the run holds from
 * its start (review of pins, re-check must-fix 1: the store tests handed the
 * tool facts production never gave it).
 */

await import("../tools/core-tools-install.js");
const { coreToolFactories } = await import("../../plugins/core-registrations.js");
const { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } = await import("../turn-origin.js");

const MAIN = "agent:main:main";
const WORKER = "agent:main:subagent:worker";
const DM = "agent:main:telegram:default:direct:4242";
const UNSTAMPED_WORKER = "agent:main:subagent:unstamped-worker";

let tempRoot = "";
let previousStateDir: string | undefined;
let cfg: PlayerOneConfig;
const runs: string[] = [];

type Pins = { execute: (id: string, params: Record<string, unknown>) => Promise<{ details: unknown }> };

/** The `pins` tool exactly as the core install registers it, for this run context. */
function pinsTool(ctx: PlayerOnePluginToolContext): Pins {
  for (const factory of coreToolFactories()) {
    try {
      const tool = factory(ctx);
      if (tool && !Array.isArray(tool) && tool.name === "pins") {
        return tool as unknown as Pins;
      }
    } catch {
      // Another tool's factory that needs more than this context.
    }
  }
  throw new Error("the core install registers no pins tool");
}

/** A turn: what the ingress registers for the run, and the owner facts the run hands its tools. */
async function turn(
  sessionKey: string,
  run: Omit<AgentRunContext, "sessionKey">,
  owner: Pick<PlayerOnePluginToolContext, "senderIsOwner" | "ownerAuthoritySource">,
) {
  const runId = `run-${runs.length}`;
  runs.push(runId);
  registerAgentRunContext(runId, { sessionKey, ...run });
  // The origin the run holds from its start, read from the facts the run is
  // started with, as `runEmbeddedPiAgent` reads them (`agents/turn-origin.ts`).
  holdRunTurnOrigin(
    runId,
    readTurnOrigin({
      sessionKey,
      inputProvenance: run.inputProvenance,
      inputSystemEntry: run.inputSystemEntry,
      senderIsOwner: owner.senderIsOwner,
      ownerAuthoritySource: owner.ownerAuthoritySource,
    }),
  );
  const tool = pinsTool({ sessionKey, runId, sandboxed: false, config: cfg, ...owner });
  return (await tool.execute("call", { action: "list" })).details as { status: string };
}

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pins-turns-")));
  const stateDir = path.join(tempRoot, "state");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  cfg = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }] },
  } as PlayerOneConfig;
  const dir = path.join(stateDir, "agents", "main", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const rows: Record<string, Partial<SessionEntry>> = {
    [MAIN]: { sessionId: "s-main", updatedAt: 1, ownerAuthority: true },
    // Started by the operator's turn, so its row records the operator's origin. A worker an origin-less turn started
    // records none, and is not the operator's (PR #205 round 2; below).
    [WORKER]: { sessionId: "s-worker", updatedAt: 1, spawnedBy: MAIN, messageOrigin: "operator" },
    [UNSTAMPED_WORKER]: { sessionId: "s-unstamped", updatedAt: 1, spawnedBy: MAIN },
    [DM]: { sessionId: "s-dm", updatedAt: 1 },
  };
  fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify(rows));
  clearConfigCache();
  await writeConfigFile(cfg);
  clearConfigCache();
});

afterEach(() => {
  for (const runId of runs.splice(0)) {
    clearAgentRunContext(runId);
  }
  resetRunTurnOriginsForTest();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  clearConfigCache();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

const TIMER_ENTRY = {
  inputSystemEntry: { type: "system-notice", text: "Check on the leads.", idempotencyKey: "t-1" },
} as const;
const NOT_OWNER = { senderIsOwner: false, ownerAuthoritySource: "none" } as const;

describe("who may pin, as production calls the tool", () => {
  // The browser's chat.send and a channel turn go through the auto-reply
  // path, which registers no provenance (`auto-reply/reply/agent-runner-execution.ts`).
  it("the operator's own turn in the main chat", async () => {
    const result = await turn(
      MAIN,
      { verboseLevel: "off", isControlUiVisible: true },
      {
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
      },
    );
    expect(result.status).toBe("ok");
  });

  // A timer's callback is a system entry the agent RPC registers, with no provenance (`agent.ts`).
  it.each([
    ["a worker", WORKER, NOT_OWNER],
    ["the stamped main chat", MAIN, { senderIsOwner: true, ownerAuthoritySource: "session-stamp" }],
  ] as const)("a session woken by its own timer: %s", async (_case, key, owner) => {
    expect((await turn(key, TIMER_ENTRY, owner)).status).toBe("ok");
  });

  it("a worker an origin-less turn started, woken by its own timer, is not the operator's", async () => {
    expect((await turn(UNSTAMPED_WORKER, TIMER_ENTRY, NOT_OWNER)).status).toBe("forbidden");
  });

  it("a teammate's message, carrying the operator's turn's origin", async () => {
    const result = await turn(
      WORKER,
      {
        inputProvenance: { kind: "inter_session", sourceSessionKey: MAIN, sourceTool: "teammate", origin: "operator" },
      },
      NOT_OWNER,
    );
    expect(result.status).toBe("ok");
  });

  it.each([
    ["a channel contact", DM, { verboseLevel: "off" }, NOT_OWNER],
    // An isolated cron or hook run hands its tools the owner flag with no source (`cron/isolated-agent/run.ts`).
    ["a hook or isolated cron run", MAIN, { verboseLevel: "off" }, { senderIsOwner: true }],
    [
      "an app on the HTTP API",
      MAIN,
      { inputProvenance: { kind: "external_user", sourceChannel: "openai-http" } },
      { senderIsOwner: true, ownerAuthoritySource: "connection" },
    ],
    ["a remote peer", MAIN, { inputProvenance: { kind: "remote_peer" } }, NOT_OWNER],
    [
      "a teammate's message carrying a contact's origin",
      WORKER,
      { inputProvenance: { kind: "inter_session", sourceSessionKey: MAIN, sourceTool: "teammate", origin: "contact" } },
      NOT_OWNER,
    ],
    [
      "a teammate's message carrying no origin",
      WORKER,
      { inputProvenance: { kind: "inter_session", sourceSessionKey: MAIN, sourceTool: "teammate" } },
      NOT_OWNER,
    ],
  ] as Array<
    [
      string,
      string,
      Omit<AgentRunContext, "sessionKey">,
      Pick<PlayerOnePluginToolContext, "senderIsOwner" | "ownerAuthoritySource">,
    ]
  >)("is refused for %s", async (_case, key, run, owner) => {
    expect((await turn(key, run, owner)).status).toBe("forbidden");
  });
});
