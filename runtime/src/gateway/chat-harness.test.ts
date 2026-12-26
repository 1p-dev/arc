import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importChats } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import {
  clearSessionStoreCacheForTest,
  resolveStorePath,
  SessionStore,
  type SessionEntry,
} from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { createSessionTarget } from "../sessions/session-target.js";
import { harnessOfChat } from "./chat-harness.js";
import { sessionIndexHandlers } from "./server-methods/session-index.js";
import { sidebarHandlers } from "./server-methods/sidebar.js";
import type { GatewayClient } from "./server-methods/types.js";
import * as transcripts from "./session-utils.fs.js";

/**
 * The harness a chat runs on, as the chat list's three reads name it: from the chat's own record, for the callers that
 * may see where a chat runs, at one batched lookup a page and no transcript.
 */

vi.mock("./session-utils.fs.js", { spy: true });

const MOVED = "agent:coder:acp:11111111-2222-4333-8444-000000000001";
const OLDER = "agent:coder:acp:11111111-2222-4333-8444-000000000002";
const CLOSED = "agent:coder:acp:11111111-2222-4333-8444-000000000003";
const ORDINARY_ON_HARNESS = "agent:main:aa:on-a-harness";
const ON_ARC = "agent:main:aa:on-arc";
const ALL = [MOVED, OLDER, CLOSED, ORDINARY_ON_HARNESS, ON_ARC];

const acp = (agent: string) => ({ agent, mode: "persistent", state: "idle" }) as unknown as SessionEntry["acp"];

function target(sessionKey: string) {
  const made = createSessionTarget({
    sessionKey,
    kind: "harness",
    harness: "antigravity",
    place: { kind: "sidekick", name: "work-box", nodeId: "node-work" },
    signIn: { home: "work-home" },
    recordedAt: 1,
  });
  if (!made.ok) {
    throw new Error(made.error);
  }
  return made.target;
}

const OPERATOR = { connect: { role: "operator", scopes: ["operator.read"] } } as unknown as GatewayClient;
const OTHER_APP = {
  connect: { role: "operator", scopes: ["operator.read"] },
  internal: { app: { source: "downloaded", name: "third-party", mintedByOwner: false } },
} as unknown as GatewayClient;
const API_KEY = {
  connect: { role: "operator", scopes: ["operator.read"] },
  internal: {
    apiKeyCaller: {
      keyId: "ak_test",
      contactId: "c-1",
      displayName: "test-key",
      scopes: ["mcp.read"],
      allowedMethods: new Set(["session_index.list"]),
    },
  },
} as unknown as GatewayClient;

let root = "";

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-harness-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", root);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", path.join(root, "1p.json"));
  clearConfigCache();
  setPlayerOneDbPathForTests(path.join(root, "1p.db"));
  setSessionsDbPathForTests(path.join(root, "sessions.db"));
  clearSessionStoreCacheForTest();

  const at = "2026-12-23T07:00:00.000Z";
  importChats(
    ALL.map((sessionKey) => ({
      sessionKey,
      sessionId: `sid-${sessionKey.slice(-6)}`,
      agentId: sessionKey.split(":")[1],
      title: "A chat",
      messageCount: 2,
      lastTextAt: at,
      createdAt: at,
      updatedAt: at,
    })),
  );
  getPlayerOneDb()
    .prepare("UPDATE session_index SET harnessMode = 'persistent' WHERE sessionKey = ?")
    .run(ORDINARY_ON_HARNESS);
  await seed(MOVED, { sessionTarget: target(MOVED) });
  await seed(OLDER, { acp: acp("claude") });
  await seed(CLOSED, {});
  await seed(ORDINARY_ON_HARNESS, { acp: acp("codex") });
  await seed(ON_ARC, {});
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closePlayerOneDb();
  closeSessionsDb();
  setPlayerOneDbPathForTests(null);
  setSessionsDbPathForTests(null);
  clearSessionStoreCacheForTest();
  clearConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
});

async function seed(key: string, entry: Partial<SessionEntry>): Promise<void> {
  const storePath = resolveStorePath(undefined, { agentId: key.split(":")[1] });
  await SessionStore.mutate(storePath, key, () => ({ sessionId: `sid-${key.slice(-6)}`, updatedAt: 1, ...entry }));
}

type Row = { sessionKey: string; harness?: string };

async function call(method: string, params: Record<string, unknown>, client: GatewayClient) {
  const handlers = { ...sessionIndexHandlers, ...sidebarHandlers } as Record<string, (request: unknown) => unknown>;
  let answer: { ok: boolean; payload?: unknown } = { ok: false };
  await handlers[method]({
    params,
    client,
    respond: (ok: boolean, payload?: unknown) => {
      answer = { ok, payload };
    },
  });
  expect(answer.ok).toBe(true);
  return answer.payload as { sessions: Row[]; session: Row };
}

const READS: Array<[string, (client: GatewayClient) => Promise<Row[]>]> = [
  [
    "sidebar.chats.list",
    async (client) =>
      (await call("sidebar.chats.list", { projectId: DEFAULT_PROJECT_ID, folder: null, limit: 40 }, client)).sessions,
  ],
  [
    "session_index.list, micro",
    async (client) => (await call("session_index.list", { sessionKeys: ALL, micro: true }, client)).sessions,
  ],
  ["session_index.list", async (client) => (await call("session_index.list", { sessionKeys: ALL }, client)).sessions],
  [
    "session_index.get",
    async (client) =>
      await Promise.all(
        ALL.map(async (sessionKey) => (await call("session_index.get", { sessionKey }, client)).session),
      ),
  ],
];

describe.each(READS)("the harness on %s", (_name, read) => {
  it("is the one the chat's record names, and is left out where it names none", async () => {
    const rows = new Map((await read(OPERATOR)).map((row) => [row.sessionKey, row]));
    expect(rows.size).toBe(ALL.length);
    expect(rows.get(MOVED)?.harness).toBe("antigravity");
    expect(rows.get(OLDER)?.harness).toBe("claude");
    expect(rows.get(ORDINARY_ON_HARNESS)?.harness).toBe("codex");
    expect(rows.get(CLOSED)).not.toHaveProperty("harness");
    expect(rows.get(ON_ARC)).not.toHaveProperty("harness");
  });

  it.each([
    ["an app that isn't the operator's", OTHER_APP],
    ["an API key", API_KEY],
  ])("is left out for %s", async (_caller, client) => {
    const rows = await read(client);
    expect(rows).toHaveLength(ALL.length);
    for (const row of rows) {
      expect(row).not.toHaveProperty("harness");
    }
  });
});

describe("what a list page costs", () => {
  const lookups = () => vi.spyOn(SessionStore, "getMany");

  it.each([
    ["sidebar.chats.list", { projectId: DEFAULT_PROJECT_ID, folder: null, limit: 40 }],
    ["session_index.list", { sessionKeys: ALL, micro: true }],
  ])("%s reads its harness chats' records in one batch per agent, and no other chat's", async (method, params) => {
    const getMany = lookups();
    await call(method, params, OPERATOR);
    const batches = getMany.mock.calls.map(([, keys]) => [...keys].toSorted());
    expect(batches.toSorted((a, b) => a.join().localeCompare(b.join()))).toEqual([
      [MOVED, OLDER, CLOSED].toSorted(),
      [ORDINARY_ON_HARNESS],
    ]);
  });

  it("a full session_index.list page takes the description and the harness from the same batch", async () => {
    const getMany = lookups();
    await call("session_index.list", { sessionKeys: ALL }, OPERATOR);
    expect(getMany).toHaveBeenCalledTimes(2);
  });

  it("a page with no harness chat reads no record", async () => {
    const getMany = lookups();
    await call("session_index.list", { sessionKeys: [ON_ARC], micro: true }, OPERATOR);
    expect(getMany).not.toHaveBeenCalled();
  });

  it("no list page reads a transcript", async () => {
    for (const [name, read] of READS) {
      if (name !== "session_index.get") {
        await read(OPERATOR);
      }
    }
    for (const reader of Object.values(transcripts)) {
      if (vi.isMockFunction(reader)) {
        expect(reader).not.toHaveBeenCalled();
      }
    }
  });
});

describe("harnessOfChat", () => {
  it("names none for a target it can't read, though the session's harness is known", () => {
    expect(harnessOfChat(MOVED, { acp: acp("claude"), sessionTarget: { version: 99 } } as never)).toBeUndefined();
  });

  it("names none for a chat bound to Arc itself", () => {
    const made = createSessionTarget({ sessionKey: ON_ARC, kind: "native", harness: "arc" });
    expect(harnessOfChat(ON_ARC, { sessionTarget: made.ok ? made.target : undefined } as never)).toBeUndefined();
  });
});
