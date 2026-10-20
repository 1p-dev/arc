import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";
import { installPublicChatMarkHooks, markIfPublicChat } from "../sessions/public-chat-mark-hooks.js";
import {
  isMarkedPublicChat,
  isMarkedPublicSession,
  resetPublicChatMarksForTests,
} from "../sessions/public-chat-marks.js";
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
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closePlayerOneDb();
  resetPublicChatMarksForTests();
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
    // A transcript read by its file finds the same mark.
    expect(isMarkedPublicSession("support", "sid-7")).toBe(true);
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
