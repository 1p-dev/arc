import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { resetSystemEventsForTest } from "../infra/system-events.js";
import { resolveChatActivitySnapshot } from "./server-methods/chat.js";
import { sessionsHandlers } from "./server-methods/sessions.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { loadSessionEntry } from "./session-utils.js";

// An agent's `compaction` tool writes `sessions.patch { key, compaction,
// initiatedBy: "agent" }` to its own chat. That write must leave the
// operator's model pin exactly as it was: on the row, in the patch answer, and
// in the chat.activity read the page makes after the `sessions.changed`
// broadcast, which is where the picker gets the pin back (T-32f9b1376129: the
// operator's picker showed the routed default right after such a write, while
// the pin held on the server).

const KEY = "agent:main:main";

let tempRoot = "";
let previousStateDir: string | undefined;

function context(broadcasts: Array<{ event: string; payload: unknown }>): GatewayRequestContext {
  return {
    chatAbortControllers: new Map(),
    loadGatewayModelCatalog: async () => [],
    getSessionEventSubscriberConnIds: () => new Set(["conn-operator-tab"]),
    broadcastToConnIds: (event: string, payload: unknown) => {
      broadcasts.push({ event, payload });
    },
    logGateway: { warn: () => {}, debug: () => {}, info: () => {} },
  } as unknown as GatewayRequestContext;
}

async function patch(params: Record<string, unknown>, ctx: GatewayRequestContext) {
  let answer: { ok: boolean; payload?: unknown; error?: { message?: string } } | undefined;
  await sessionsHandlers["sessions.patch"]({
    req: { id: "compaction-keeps-pin" } as never,
    params,
    respond: (ok, payload, error) => {
      answer = { ok, payload, error };
    },
    context: ctx as never,
    client: null,
    isWebchatConnect: () => false,
  });
  if (!answer?.ok) {
    throw new Error(answer?.error?.message ?? "sessions.patch failed");
  }
  return answer.payload as { entry: SessionEntry; resolved: { modelProvider?: string; model?: string } };
}

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "compaction-keeps-pin-")));
  const stateDir = path.join(tempRoot, "state");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  const cfg = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }] },
  } as PlayerOneConfig;
  const dir = path.join(stateDir, "agents", "main", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const row: Partial<SessionEntry> = {
    sessionId: "s-main",
    updatedAt: 1,
    ownerAuthority: true,
    providerOverride: "anthropic",
    modelOverride: "claude-opus-5-5",
  };
  fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify({ [KEY]: row }), "utf8");
  clearConfigCache();
  await writeConfigFile(cfg);
  clearConfigCache();
  resetSystemEventsForTest();
});

afterEach(() => {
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

describe("an agent's compaction settings write keeps the operator's model pin", () => {
  it("on the row, in the patch answer, in the broadcast and in the activity read-back", async () => {
    const broadcasts: Array<{ event: string; payload: unknown }> = [];
    const ctx = context(broadcasts);

    const answer = await patch(
      { key: KEY, compaction: { idle: { enabled: true, percent: 40 } }, initiatedBy: "agent" },
      ctx,
    );

    expect(answer.entry.compaction).toEqual({ idle: { enabled: true, percent: 40 } });
    expect(answer.entry.providerOverride).toBe("anthropic");
    expect(answer.entry.modelOverride).toBe("claude-opus-5-5");
    expect(answer.entry.modelInitiatedBy).toBeUndefined();
    expect(answer.resolved).toMatchObject({ modelProvider: "anthropic", model: "claude-opus-5-5" });

    const stored = loadSessionEntry(KEY).entry;
    expect(stored?.providerOverride).toBe("anthropic");
    expect(stored?.modelOverride).toBe("claude-opus-5-5");
    expect(stored?.modelInitiatedBy).toBeUndefined();

    // The page learns of the write from this broadcast and re-reads the pin.
    expect(broadcasts).toEqual([
      expect.objectContaining({
        event: "sessions.changed",
        payload: expect.objectContaining({ sessionKey: KEY, reason: "patch" }),
      }),
    ]);

    const activity = await resolveChatActivitySnapshot(KEY, ctx);
    expect(activity.providerOverride).toBe("anthropic");
    expect(activity.modelOverride).toBe("claude-opus-5-5");
    expect(activity.modelInitiatedBy).toBeNull();
    expect(activity.modelChosenBy).toEqual({ by: "you" });
  });
});
