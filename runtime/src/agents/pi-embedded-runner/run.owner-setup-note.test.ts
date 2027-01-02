/**
 * What the agent reads when a call is refused in a chat, through a real run: in a channel's direct chat that carries the
 * owner's mark while the owner list does not name the peer, how the owner names himself; everywhere else the plain words.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { createChannelTestPluginBase, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
  resetRunOverflowCompactionHarnessMocks,
} from "./run.overflow-compaction.harness.js";

// An agent with no tool policy, so only the owner's authority decides what loads; a load is not stored.
vi.mock("../tools/policy/allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/policy/allowlist.js")>()),
  readAgentToolAllowlist: async () => null,
}));
vi.mock("../tools/policy/session-loaded-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/policy/session-loaded-tools.js")>()),
  loadTools: async (_agentId: string, _sessionKey: string, names: string[]) => ({ added: names, alreadyPresent: [] }),
}));

async function loadModules() {
  const { runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness();
  // The same module instances run.ts reads (the harness resets the module registry).
  return {
    runEmbeddedPiAgent,
    config: await import("../../config/config.js"),
    store: await import("../../config/sessions/store.js"),
    paths: await import("../../config/sessions/paths.js"),
    sessionsDb: await import("../../config/sessions/sessions-db.js"),
    plugins: await import("../../plugins/runtime.js"),
    creatorOwner: await import("../../cron/creator-owner.js"),
    turnOrigin: await import("../turn-origin.js"),
    inside: await import("../tools/policy/inside-session.js"),
    hook: await import("../pi-tools.before-tool-call.js"),
    toolsLoad: await import("../tools/policy/tools-load.js"),
    tracker: await import("../tools/policy/failure-loop-tracker.js"),
    catalog: await import("../tools/registry/catalog.js"),
  };
}
let m: Awaited<ReturnType<typeof loadModules>>;

const TELEGRAM = "agent:main:telegram:default:direct:111";
const LINE = "agent:main:line:default:direct:u0abc";
const HARNESS = "agent:main:mcp:default:direct:key-1";
const GROUP = "agent:main:telegram:group:-100200";

const AGENTS_MESSAGE: InputProvenance = {
  kind: "inter_session",
  sourceSessionKey: "agent:main:main",
  sourceTool: "teammate",
  origin: "operator",
};
const API_CALL: InputProvenance = { kind: "external_user", sourceChannel: "platform-caller", origin: "api" };

const PLAIN = {
  read: "This isn't available for other people's chats.",
  cron: "This isn't available for other people's chats.",
  load:
    "Owner-only, cannot load in this session: cron. Owner authority was not present when this run registered its tools. " +
    "This is expected for a non-owner sender or subagent; for an owner-initiated internal run, it means delegated owner " +
    "authority was not preserved to this point. This tool is dispatchable only with owner authority, so loading cannot " +
    'attach it -- it would return "not found" at call time. Do NOT retry. Achieve the goal another way, or hand it back ' +
    "to the owner / operator agent to run it.",
  stop: [
    "⚠ **STOP. Tool `cron` is owner-only (failed 2x in a row).**",
    "",
    "It is dispatchable only in an owner session. `tools_load` reports it loaded but it is stripped at call time for " +
      "non-owner senders (e.g. a spawned subagent), so retrying or re-loading will keep failing. Do NOT call `cron` or " +
      "`tools_load` it again. Either:",
    "  • achieve the goal a different way with the tools you already have, or",
    "  • hand it back to the owner / operator agent to run `cron`, or",
    "  • stop and tell the user this action needs an owner session.",
    "",
    "---",
  ],
  warning: [
    '## ⚠️ Tool "cron" is owner-only (2x in a row)',
    "",
    "STOP retrying. It is dispatchable only in an owner session; `tools_load` cannot attach it for a non-owner sender " +
      "(e.g. a spawned subagent), so loading will not help.",
    "",
    "Achieve the goal another way, or hand it back to the owner / operator agent to run `cron`.",
  ],
};

const NOTE =
  "This chat isn't set up as the owner's, so this isn't available here. Tell the person: if you are the owner, first " +
  "send /whoami in every chat app you use with Arc, then ask your main agent in the web app to add each one, like " +
  '"telegram:<your id>", to commands.ownerAllowFrom. From then on, owner commands in chat apps work only for the people ' +
  "on that list.";

const PREV_STATE_DIR = process.env.PLAYER_ONE_STATE_DIR;
const PREV_CONFIG_PATH = process.env.PLAYER_ONE_CONFIG_PATH;
let tmpDir = "";

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

/** One run in a chat, and what each refusal says while it lasts; `undefined` where the call is let through. */
async function refusalsIn(chat: {
  sessionKey: string;
  row: Partial<SessionEntry>;
  ownerAllowFrom?: string[];
  inputProvenance?: InputProvenance;
}) {
  const { sessionKey } = chat;
  const cfg = {
    agents: { list: [{ id: "main", default: true }] },
    channels: { telegram: { name: "Telegram" }, line: { name: "LINE" } },
    commands: { ownerAllowFrom: chat.ownerAllowFrom ?? [] },
  } as PlayerOneConfig;
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH!, JSON.stringify(cfg), "utf8");
  m.config.clearConfigCache();
  m.config.setRuntimeConfigSnapshot(cfg);

  const storePath = m.paths.resolveStorePath(undefined, { agentId: "main" });
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const sessionFile = path.join(path.dirname(storePath), "sess-owner-setup.jsonl");
  fs.writeFileSync(sessionFile, "", "utf8");
  const entry: SessionEntry = { sessionId: "sess-owner-setup", updatedAt: Date.now(), sessionFile, ...chat.row };
  await m.store.updateSessionStore(storePath, "test:seed-owner-setup", (entries) => {
    entries[sessionKey] = entry;
  });

  // As the `agent` method judges it: an API caller is never the owner, any other turn here is by the stored mark.
  const senderIsOwner = !chat.inputProvenance && m.inside.storedOwnerMarkCounts(sessionKey, entry);
  let seen: Record<string, unknown> | undefined;
  mockedRunEmbeddedAttempt.mockImplementationOnce(async (raw) => {
    const { runId } = raw as { runId: string };
    const call = async (toolName: string) => {
      const outcome = await m.hook.runBeforeToolCallHook({
        toolName,
        params: {},
        ctx: { agentId: "main", sessionKey, runId },
      });
      return outcome.blocked ? outcome.reason : undefined;
    };
    const load = (await m.toolsLoad
      .createToolsLoadTool(sessionKey, "main", senderIsOwner)
      .execute("call-load", { tools: ["cron"] })) as { status?: string; message?: string };
    for (let index = 0; index < m.tracker.NOT_FOUND_THRESHOLD; index += 1) {
      m.tracker.recordToolCallOutcome({
        sessionKey,
        toolName: "cron",
        isError: true,
        resultText: "Tool cron not found",
        notFoundCase: "owner_only",
      });
    }
    seen = {
      read: await call("read"),
      cron: await call("cron"),
      load: load.status === "error" ? load.message : undefined,
      stop: m.tracker.getInlineLoopStop(sessionKey)?.split("\n"),
      warning: m.tracker.consumeNotFoundWarning(sessionKey)?.split("\n"),
    };
    return makeAttemptResult();
  });
  await m.runEmbeddedPiAgent({
    ...overflowBaseRunParams,
    agentId: "main",
    runId: "run-owner-setup",
    sessionKey,
    sessionId: entry.sessionId,
    sessionFile,
    senderIsOwner,
    inputProvenance: chat.inputProvenance ?? AGENTS_MESSAGE,
  } as Parameters<typeof m.runEmbeddedPiAgent>[0]);
  m.tracker.resetFailureLoop(sessionKey);
  return seen;
}

beforeAll(async () => {
  m = await loadModules();
  // As the gateway registers it (`gateway/server.impl.ts`).
  m.inside.registerChannelChatOwnerCheck((chat) =>
    m.creatorOwner.isCronCreatorChannelOwner(m.config.loadConfig(), {
      provider: chat.channel,
      senderId: chat.peerId,
      ...(chat.accountId ? { accountId: chat.accountId } : {}),
    }),
  );
  m.catalog.recordPluginTool({ name: "cron", description: "Manage scheduled jobs.", ownerOnly: true });
});

beforeEach(() => {
  resetRunOverflowCompactionHarnessMocks();
  // Before each test: the shared setup puts its default channels back after every one.
  m.plugins.setActivePluginRegistry(
    createTestRegistry(
      ["telegram", "line", "mcp"].map((id) => ({
        pluginId: id,
        plugin: createChannelTestPluginBase({ id }),
        source: "test",
      })),
    ),
  );
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "owner-setup-note-"));
  process.env.PLAYER_ONE_STATE_DIR = tmpDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(tmpDir, "1p.json");
  m.sessionsDb.setSessionsDbPathForTests(path.join(tmpDir, "sessions.db"));
  m.turnOrigin.resetRunTurnOriginsForTest();
});

afterEach(() => {
  m.turnOrigin.resetRunTurnOriginsForTest();
  m.store.clearSessionStoreCacheForTest();
  m.sessionsDb.closeSessionsDb();
  m.sessionsDb.setSessionsDbPathForTests(null);
  m.config.clearConfigCache();
  m.config.clearRuntimeConfigSnapshot();
  restoreEnv("PLAYER_ONE_STATE_DIR", PREV_STATE_DIR);
  restoreEnv("PLAYER_ONE_CONFIG_PATH", PREV_CONFIG_PATH);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("what a refused call says", () => {
  it("in a marked direct chat whose peer nobody named: how the owner names himself, while the run lasts", async () => {
    const seen = await refusalsIn({ sessionKey: TELEGRAM, row: { ownerAuthority: true, chatType: "direct" } });

    expect(seen).toEqual({
      read: NOTE,
      cron: NOTE,
      load: `${PLAIN.load} ${NOTE}`,
      stop: [...PLAIN.stop.slice(0, -2), NOTE, "", "---"],
      warning: [...PLAIN.warning, NOTE],
    });
    expect(m.inside.ownerSetupNote(TELEGRAM)).toBe("");
  });

  it("in a marked LINE chat: the same, with LINE's form of the id", async () => {
    const seen = await refusalsIn({ sessionKey: LINE, row: { ownerAuthority: true, chatType: "direct" } });

    expect(seen).toMatchObject({ read: NOTE.replace("telegram:", "line:") });
  });

  it("nothing in the same chat once the owner list names its peer: the calls go through", async () => {
    const seen = await refusalsIn({
      sessionKey: TELEGRAM,
      row: { ownerAuthority: true, chatType: "direct" },
      ownerAllowFrom: ["telegram:111"],
    });

    expect(seen).toMatchObject({ read: undefined, cron: undefined, load: undefined, stop: PLAIN.stop });
  });

  it("the plain words in a coding harness's marked chat, where the mark counts but the gate refuses", async () => {
    const seen = await refusalsIn({ sessionKey: HARNESS, row: { ownerAuthority: true, chatType: "direct" } });

    expect(seen).toMatchObject({ read: PLAIN.read, cron: PLAIN.cron, load: undefined, stop: PLAIN.stop });
  });

  it.each([
    ["a direct chat without the mark", { sessionKey: TELEGRAM, row: { chatType: "direct" } }],
    ["a marked group", { sessionKey: GROUP, row: { ownerAuthority: true, chatType: "group" } }],
    [
      "a marked direct chat, for an API caller",
      { sessionKey: TELEGRAM, row: { ownerAuthority: true, chatType: "direct" }, inputProvenance: API_CALL },
    ],
  ] as Array<[string, Parameters<typeof refusalsIn>[0]]>)("the plain words in %s", async (_name, chat) => {
    expect(await refusalsIn(chat)).toEqual(PLAIN);
  });
});
