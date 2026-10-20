import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import { gateChatRead } from "../agents/tools/transcript-read-gate.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";
import {
  installPublicChatMarkHooks,
  markIfPublicChat,
  PUBLIC_CHAT_SWEEP_RETRY_MS,
  publicChatSweepForTests,
  resetPublicChatSweepForTests,
} from "../sessions/public-chat-mark-hooks.js";
import { isMarkedPublicChat, wasAgentEverPublic, resetPublicChatMarksForTests } from "../sessions/public-chat-marks.js";
import { markJailedAgentChatsPaged } from "../sessions/public-chat-sweep.js";
import { isPublicChat, publicChatAccess } from "../sessions/public-chat.js";
import { captureEnv } from "../test-utils/env.js";
import { migration } from "./2026-10-21-public-chat-marks.js";
import { PLAYER_ONE_MIGRATIONS, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * A public chat stays public (review of audit item A3, S5): a chat seen with
 * its agent jailed carries a mark for good, so switching the agent's sandbox
 * off, or deleting the agent, does not turn its visitors' words into ordinary
 * chat for main. The boot migration marks the chats that already exist, the
 * hooks mark new ones, and neither marks on an unreadable registry's guess.
 * The registry, the session stores and `1p.db` are real, under a temporary
 * state directory.
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const VISITOR_CHAT = "agent:support:telegram:default:direct:4477";

let root: string;
let env: ReturnType<typeof captureEnv>;
let lines: string[];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };

function writeConfig(agents: Array<Record<string, unknown>>): void {
  fs.writeFileSync(path.join(root, "state", "1p.json"), `${JSON.stringify({ agents: { list: agents } })}\n`);
  invalidateAgentLocalResourcePrincipalCache();
}

const JAILED = [{ id: "main" }, { id: "support", sandbox: { mode: "all" } }];
const UNJAILED = [{ id: "main" }, { id: "support" }];

async function seedSession(agentId: string, sessionKey: string, sessionId: string): Promise<void> {
  await SessionStore.upsert(resolveStorePath(undefined, { agentId }), sessionKey, {
    sessionId,
    updatedAt: Date.now(),
  } as never);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "public-chat-marks-"));
  fs.mkdirSync(path.join(root, "state"), { recursive: true });
  env = captureEnv(["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]);
  process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "state", "1p.json");
  writeConfig(JAILED);
  closePlayerOneDb();
  resetPublicChatMarksForTests();
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closePlayerOneDb();
  resetPublicChatMarksForTests();
  resetPublicChatSweepForTests();
  env.restore();
  invalidateAgentLocalResourcePrincipalCache();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a chat seen with its agent jailed stays public", () => {
  it("is marked, and stays public for main after the sandbox is switched off", () => {
    expect(markIfPublicChat({ sessionKey: VISITOR_CHAT, agentId: "support", sessionId: "sid-7" })).toBe(true);
    writeConfig(UNJAILED);
    expect(isPublicChat(VISITOR_CHAT)).toBe(true);
    expect(publicChatAccess({ requesterAgentId: "main", sessionKey: VISITOR_CHAT, optIn: false })).toBe("hidden");
    expect(publicChatAccess({ requesterAgentId: "main", sessionKey: VISITOR_CHAT, optIn: true })).toBe("fenced");
    expect(wasAgentEverPublic("support")).toBe(true);
  });

  it("keeps every transcript in a once-jailed agent's folder public to a reader by file (round 2, S2)", () => {
    markIfPublicChat({ sessionKey: VISITOR_CHAT, agentId: "support", sessionId: "sid-1" });
    writeConfig(UNJAILED);
    const sessions = path.join(root, "state", "agents", "support", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    // A later session of the marked chat, and a topic file named past its session id.
    for (const name of ["sid-2.jsonl", "sid-1-topic-refunds.jsonl"]) {
      const file = path.join(sessions, name);
      fs.writeFileSync(file, "{}");
      expect(gateChatRead({ requesterAgentId: "main", transcriptFile: file, optIn: false }).kind).toBe("refused");
      expect(gateChatRead({ requesterAgentId: "main", transcriptFile: file, optIn: true }).kind).toBe("fenced");
    }
    // An agent never seen jailed keeps its transcripts ordinary.
    const mainSessions = path.join(root, "state", "agents", "main", "sessions");
    fs.mkdirSync(mainSessions, { recursive: true });
    fs.writeFileSync(path.join(mainSessions, "sid-3.jsonl"), "{}");
    expect(
      gateChatRead({ requesterAgentId: "main", transcriptFile: path.join(mainSessions, "sid-3.jsonl"), optIn: false })
        .kind,
    ).toBe("visible");
  });

  it("stays public after the agent is deleted", () => {
    markIfPublicChat({ sessionKey: VISITOR_CHAT, agentId: "support" });
    writeConfig([{ id: "main" }]);
    expect(isPublicChat(VISITOR_CHAT)).toBe(true);
  });

  it("an ordinary agent's chat is not marked, and an unjailed public agent's new chat is ordinary", () => {
    expect(markIfPublicChat({ sessionKey: "agent:main:aa:1", agentId: "main" })).toBe(false);
    writeConfig(UNJAILED);
    expect(markIfPublicChat({ sessionKey: "agent:support:aa:new", agentId: "support" })).toBe(false);
    expect(isPublicChat("agent:support:aa:new")).toBe(false);
  });

  it("never marks on an unreadable registry's guess", () => {
    fs.writeFileSync(path.join(root, "state", "1p.json"), '{"agents": {"list": [{"id": "main"');
    invalidateAgentLocalResourcePrincipalCache();
    expect(markIfPublicChat({ sessionKey: "agent:main:aa:1", agentId: "main" })).toBe(false);
    writeConfig(UNJAILED);
    expect(isMarkedPublicChat("agent:main:aa:1")).toBe(false);
  });

  it("the hooks mark at the start of a run and on a message written", () => {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
    const api = {
      on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
      logger: { warn: () => {} },
    } as unknown as PlayerOnePluginApi;
    installPublicChatMarkHooks(api);
    handlers.get("session_start")!({ sessionId: "s-1" }, { sessionKey: "agent:support:aa:1", agentId: "support" });
    handlers.get("before_message_write")!({ message: {} }, { sessionKey: "agent:support:aa:2", agentId: "support" });
    writeConfig(UNJAILED);
    expect(isPublicChat("agent:support:aa:1")).toBe(true);
    expect(isPublicChat("agent:support:aa:2")).toBe(true);
  });
});

describe("a registry outage (round 2, N2)", () => {
  it("leaves no visitor chat unmarked: the hooks sweep the jailed agents' chats once it ends", async () => {
    await seedSession("support", VISITOR_CHAT, "sid-1");
    const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
    installPublicChatMarkHooks({
      on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
      logger: { warn: () => {} },
    } as unknown as PlayerOnePluginApi);
    const write = (sessionKey: string, agentId: string) =>
      handlers.get("before_message_write")!({ message: {} }, { sessionKey, agentId });

    // The visitor's whole chat happens while the registry cannot be read.
    fs.writeFileSync(path.join(root, "state", "1p.json"), '{"agents": {"list": [{"id": "support", "sandbox"');
    invalidateAgentLocalResourcePrincipalCache();
    write(VISITOR_CHAT, "support");
    expect(publicChatSweepForTests()).toBeNull();

    // It recovers; the next write anywhere starts the sweep.
    writeConfig(JAILED);
    write("agent:main:aa:1", "main");
    await publicChatSweepForTests();
    writeConfig(UNJAILED);
    expect(isPublicChat(VISITOR_CHAT)).toBe(true);
    expect(wasAgentEverPublic("support")).toBe(true);
  });
});

describe("the sweep on a live gateway (round 3, N1)", () => {
  it("marks a page per transaction and hands the event loop back before each one", async () => {
    for (let i = 0; i < 5; i += 1) {
      await seedSession("support", `agent:support:aa:${i}`, `sid-${i}`);
    }
    const db = getPlayerOneDb();
    const exec = db.exec.bind(db);
    const order: string[] = [];
    vi.spyOn(db, "exec").mockImplementation((sql: string) => {
      if (sql === "COMMIT") {
        order.push("commit");
      }
      exec(sql);
    });
    let ticking = true;
    const tick = () => {
      if (ticking) {
        order.push("tick");
        setImmediate(tick);
      }
    };
    setImmediate(tick);
    const marked = await markJailedAgentChatsPaged({ pageSize: 2 });
    ticking = false;
    expect(marked).toBe(5);
    // The agents, then pages of two, two and one: a commit each, and a turn
    // of the loop for everything else before every one.
    expect(order.filter((entry) => entry === "commit")).toHaveLength(4);
    expect(order.join(" ")).not.toMatch(/commit commit/);
    writeConfig(UNJAILED);
    for (let i = 0; i < 5; i += 1) {
      expect(isPublicChat(`agent:support:aa:${i}`)).toBe(true);
    }
  });

  it("does not list the stores again on every message after a failed sweep, only once the backoff has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await seedSession("support", VISITOR_CHAT, "sid-1");
    const listings = [vi.spyOn(SessionStore, "keys"), vi.spyOn(SessionStore, "list")];
    for (const spy of listings) {
      spy.mockImplementation(() => {
        throw new Error("sessions.db cannot be read");
      });
    }
    const listed = () => listings.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
    const warnings: string[] = [];
    const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
    installPublicChatMarkHooks({
      on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
      logger: { warn: (line: string) => warnings.push(line) },
    } as unknown as PlayerOnePluginApi);
    const write = (sessionKey: string, agentId: string) =>
      handlers.get("before_message_write")!({ message: {} }, { sessionKey, agentId });

    fs.writeFileSync(path.join(root, "state", "1p.json"), '{"agents": {"list": [{"id": "support", "sandbox"');
    invalidateAgentLocalResourcePrincipalCache();
    write(VISITOR_CHAT, "support");
    writeConfig(JAILED);
    write("agent:main:aa:1", "main");
    await publicChatSweepForTests();
    expect(listed()).toBe(1);
    expect(warnings.join("\n")).toMatch(/sweep after a registry outage failed, next try in 60s/);

    // Messages keep coming: none of them starts a sweep inside the backoff.
    for (let i = 2; i < 6; i += 1) {
      write(`agent:main:aa:${i}`, "main");
      expect(publicChatSweepForTests()).toBeNull();
    }
    expect(listed()).toBe(1);

    // Once it has passed, the next message does, and the chat is marked.
    vi.setSystemTime(Date.now() + PUBLIC_CHAT_SWEEP_RETRY_MS);
    for (const spy of listings) {
      spy.mockRestore();
    }
    write("agent:main:aa:6", "main");
    await publicChatSweepForTests();
    writeConfig(UNJAILED);
    expect(isPublicChat(VISITOR_CHAT)).toBe(true);
  });
});

describe("the boot migration", () => {
  it("is registered with the common runner", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(migration.id);
  });

  it("marks every chat of every agent jailed now, once, and the marks outlive the jail", async () => {
    await seedSession("support", VISITOR_CHAT, "sid-1");
    await seedSession("support", "agent:support:a2a:77", "sid-2");
    await seedSession("main", "agent:main:aa:1", "sid-3");
    const first = runPlayerOneMigrations({ migrations: [migration], log });
    expect(first.results.find((result) => result.id === migration.id)).toMatchObject({
      outcome: "ran",
      verified: true,
    });
    writeConfig(UNJAILED);
    expect(isPublicChat(VISITOR_CHAT)).toBe(true);
    expect(isPublicChat("agent:support:a2a:77")).toBe(true);
    expect(isPublicChat("agent:main:aa:1")).toBe(false);
    expect(wasAgentEverPublic("support")).toBe(true);
    expect(wasAgentEverPublic("main")).toBe(false);
    // Running it again is a no-op the runner reports as already done.
    const second = runPlayerOneMigrations({ migrations: [migration], log });
    expect(second.results.find((result) => result.id === migration.id)?.outcome).not.toBe("ran");
  });

  it("waits for a boot that can read the registry", async () => {
    await seedSession("support", VISITOR_CHAT, "sid-1");
    fs.writeFileSync(path.join(root, "state", "1p.json"), '{"agents": {"list": [{"id": "support", "sandbox"');
    invalidateAgentLocalResourcePrincipalCache();
    const summary = runPlayerOneMigrations({ migrations: [migration], log });
    expect(summary.results.find((result) => result.id === migration.id)?.outcome).toBe("deferred");
    writeConfig(UNJAILED);
    expect(isMarkedPublicChat(VISITOR_CHAT)).toBe(false);
  });
});
