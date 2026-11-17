import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionIndexGet, sessionIndexSetLineage } from "../chat-catalog/session-index.js";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  AGENT_TOOL_CLIENT_DISPLAY_NAME,
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../gateway/protocol/client-info.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { isSessionAncestor } from "./session-subtree.js";

/**
 * `arc.move`: the operator brings an existing chat into a division, on the
 * real store and catalogue. Only the operator's own connection may; a chat
 * that already has a manager, a scheduled or another instance's chat, and a
 * chat whose branch leads a division the arc already has are refused.
 *
 *   TOP > A (div-a), TOP > B (div-b); CHAT, on its own, with HELPER below it
 *
 * Each manager leads the division it belongs to (`arcTeam` equal to
 * `arcTeamsLed`), as a start gives it; the main chat leads none.
 */

const notices: Array<{ sessionKey: string; type: string }> = [];
vi.mock("../gateway/system-entry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/system-entry.js")>()),
  appendSystemEntryInSessionLane: async (params: { sessionKey: string; type: string }) => {
    notices.push({ sessionKey: params.sessionKey, type: params.type });
    return { ok: true };
  },
}));

const { ARC_MOVE_METHOD, createArcMoveHandlers } = await import("./arc-move-rpc.js");

const TOP = "agent:main:main";
const A = "agent:main:subagent:manager-a";
const B = "agent:main:subagent:manager-b";
const CHAT = "agent:main:aa:operator-chat";
const HELPER = "agent:main:subagent:chat-helper";
const CO = "agent:main:subagent:co-manager";

let tempRoot = "";
let previousStateDir: string | undefined;

function storePath(): string {
  return path.join(tempRoot, "state", "agents", "main", "sessions", "sessions.json");
}

function client(id: string, mode: string, extra: Record<string, unknown> = {}) {
  return { connect: { client: { id, version: "4.0.35", platform: "test", mode, ...extra } } };
}

const dashboard = client(GATEWAY_CLIENT_IDS.WEBCHAT_UI, GATEWAY_CLIENT_MODES.WEBCHAT);
const agentTool = client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, GATEWAY_CLIENT_MODES.BACKEND, {
  displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME,
});

async function seed(key: string, fields: Partial<SessionEntry>, lead: string | null, depth: number) {
  await SessionStore.upsert(storePath(), key, { sessionId: `sid-${key}`, updatedAt: 1, ...fields } as SessionEntry);
  sessionIndexSetLineage(key, { leadKey: lead, rootKey: lead ? TOP : key, depth });
}

beforeEach(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-arc-move-rpc-"));
  const stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(path.dirname(storePath()), { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
  clearConfigCache();
  notices.length = 0;
  await seed(TOP, {}, null, 0);
  const manager = { role: "manager", spawnDepth: 1, rootSessionKey: TOP, spawnedBy: TOP, reportsTo: TOP };
  await seed(A, { ...manager, arcTeam: "div-a", arcTeamsLed: ["div-a"], label: "a" }, TOP, 1);
  await seed(B, { ...manager, arcTeam: "div-b", arcTeamsLed: ["div-b"], label: "b" }, TOP, 1);
  await seed(CHAT, { label: "my chat" }, null, 0);
  await SessionStore.upsert(storePath(), HELPER, {
    sessionId: "sid-helper",
    updatedAt: 1,
    spawnedBy: CHAT,
    reportsTo: CHAT,
    spawnDepth: 1,
    rootSessionKey: CHAT,
  } as SessionEntry);
  sessionIndexSetLineage(HELPER, { leadKey: CHAT, rootKey: CHAT, depth: 1 });
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

async function adopt(params: Record<string, unknown>, caller: unknown = dashboard) {
  const respond = vi.fn();
  await createArcMoveHandlers()[ARC_MOVE_METHOD]({
    params,
    respond,
    client: caller as never,
    req: { type: "req", id: "req-1", method: ARC_MOVE_METHOD } as never,
    isWebchatConnect: () => false,
    context: {} as never,
  });
  const [ok, payload, error] = respond.mock.calls[0] ?? [];
  return { ok, payload: payload as Record<string, unknown> | undefined, error: error as { details?: unknown } };
}

const row = (key: string) => loadSessionEntry(key).entry;

describe("arc.move", () => {
  it("brings the operator's chat into a division, with its helpers, as a worker under the division's lead", async () => {
    const answer = await adopt({ sessionKey: CHAT, arcDivision: "div-b", label: "researcher" });
    expect(answer.payload).toMatchObject({
      ok: true,
      status: "moved",
      sessionKey: CHAT,
      from: { manager: null },
      to: { manager: B, division: "div-b" },
      below: 1,
    });
    expect(row(CHAT)).toMatchObject({
      reportsTo: B,
      arcTeam: "div-b",
      role: "worker",
      label: "researcher",
      spawnDepth: 2,
      rootSessionKey: TOP,
    });
    expect(row(CHAT)?.spawnedBy).toBeUndefined();
    expect(row(HELPER)).toMatchObject({ reportsTo: CHAT, spawnDepth: 3, rootSessionKey: TOP });
    expect(sessionIndexGet(CHAT)).toMatchObject({ leadKey: B, rootKey: TOP, depth: 2 });
    expect(isSessionAncestor({ ancestorKey: B, sessionKey: HELPER })).toBe(true);
    expect(notices).toEqual([{ sessionKey: CHAT, type: "arc-moved" }]);
  });

  it("is the operator's alone: an agent's tool is refused, and nothing moves", async () => {
    const answer = await adopt({ sessionKey: CHAT, arcDivision: "div-b" }, agentTool);
    expect(answer.ok).toBe(false);
    expect(answer.error.details).toEqual({ reason: "operator_only" });
    expect(row(CHAT)?.reportsTo).toBeUndefined();
  });

  it.each([
    ["a chat that already has a manager", A, "div-b", "has_manager"],
    ["a scheduled run", "agent:main:cron:nightly:run:1", "div-b", "not_adoptable"],
    ["a chat another instance opened", "agent:main:a2a:peer-chat", "div-b", "not_adoptable"],
    ["a division no live session leads", CHAT, "div-gone", "unknown_division"],
  ])("refuses %s", async (_name, sessionKey, arcDivision, code) => {
    if (!row(sessionKey)) {
      await seed(sessionKey, {}, null, 0);
    }
    const answer = await adopt({ sessionKey, arcDivision });
    expect(answer.payload).toMatchObject({ ok: false, code });
  });

  it("refuses a chat whose branch leads a division the arc already has", async () => {
    await SessionStore.update(storePath(), CHAT, async () => ({ arcTeamsLed: ["div-a"] }));
    const answer = await adopt({ sessionKey: CHAT, arcDivision: "div-b" });
    expect(answer.payload).toMatchObject({ ok: false, code: "division_id_taken" });
    expect(row(CHAT)?.reportsTo).toBeUndefined();
  });

  // A division may have several managers (Frank, 2026-11-17: "the parent
  // division was the main manager"): a co-manager is in the division as a
  // manager and leads nothing, and the operator may name it as the manager.
  describe("a division with several managers", () => {
    const addCoManager = () =>
      seed(
        CO,
        {
          role: "manager",
          arcTeam: "div-a",
          spawnedBy: TOP,
          reportsTo: TOP,
          spawnDepth: 1,
          rootSessionKey: TOP,
          label: "co",
        },
        TOP,
        1,
      );
    const end = (key: string) => SessionStore.update(storePath(), key, async () => ({ status: "killed" }));

    it("accepts a co-manager as the manager the chat goes under", async () => {
      await addCoManager();
      const answer = await adopt({ sessionKey: CHAT, arcDivision: "div-a", under: CO });

      expect(answer.payload).toMatchObject({ ok: true, status: "moved", to: { manager: CO, division: "div-a" } });
      expect(row(CHAT)).toMatchObject({ reportsTo: CO, arcTeam: "div-a", role: "worker", spawnDepth: 2 });
    });

    it("refuses a manager named under that is neither the division's lead nor one of its managers", async () => {
      const answer = await adopt({ sessionKey: CHAT, arcDivision: "div-a", under: B });

      expect(answer.payload).toMatchObject({ ok: false, code: "unknown_division" });
      expect(row(CHAT)?.reportsTo).toBeUndefined();
    });

    it("goes under the lead while it lives, co-managers or not", async () => {
      await addCoManager();
      const answer = await adopt({ sessionKey: CHAT, arcDivision: "div-a" });

      expect(answer.payload).toMatchObject({ ok: true, to: { manager: A, division: "div-a" } });
    });

    it("falls back to a live co-manager when the lead has ended, never going under the dead lead", async () => {
      await addCoManager();
      await end(A);
      const answer = await adopt({ sessionKey: CHAT, arcDivision: "div-a" });

      expect(answer.payload).toMatchObject({ ok: true, to: { manager: CO, division: "div-a" } });
      expect(row(CHAT)?.reportsTo).toBe(CO);
    });

    it("is refused when the lead has ended and no other manager of the division is alive", async () => {
      await addCoManager();
      await end(A);
      await end(CO);
      const answer = await adopt({ sessionKey: CHAT, arcDivision: "div-a" });

      expect(answer.payload).toMatchObject({
        ok: false,
        code: "unknown_division",
        message: expect.stringContaining("div-a has no live manager"),
      });
      expect(row(CHAT)?.reportsTo).toBeUndefined();
    });

    it("is refused for a division with one manager that has ended", async () => {
      await end(B);
      const answer = await adopt({ sessionKey: CHAT, arcDivision: "div-b" });

      expect(answer.payload).toMatchObject({ ok: false, code: "unknown_division" });
      expect(row(CHAT)?.reportsTo).toBeUndefined();
    });
  });
});
