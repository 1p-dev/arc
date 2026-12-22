import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openHarnessAgentChat } from "../agents/agent-harness/open-chat.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
} from "./harness-session/credential.js";
import { connectHarnessSession } from "./harness-session/in-process.test-helpers.js";
import { resetMcpRateLimitsForTests } from "./request-budget.js";

/**
 * End-to-end T-1208 harness-session MCP door checks with the real SessionStore,
 * real `readSessionOrigin`, and real `sessionTurnUseContext` (between turns):
 * - A dashboard-opened harness (`openHarnessAgentChat`, `byPerson: true`) records
 *   `messageOrigin: "operator"` and keeps an allowed agent tool between turns.
 * - A harness spawned from a contact turn (`messageOrigin: "contact"`) stays outside
 *   between turns and is refused with `outside_turn`.
 * - A configured ACP channel binding (`agent:<id>:acp:binding:...`, no `messageOrigin`)
 *   stays outside between turns and is refused with `outside_turn`.
 */

const DASHBOARD_SESSION = "agent:claude:acp:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONTACT_SPAWNED_SESSION = "agent:claude:acp:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BINDING_SESSION = "agent:claude:acp:binding:telegram:default:0123456789abcdef";

const state = vi.hoisted(() => ({
  cfg: {
    acp: { enabled: true },
    agents: { list: [{ id: "main" }, { id: "claude", tools: { allow: ["*"] } }] },
  } as PlayerOneConfig,
  ran: [] as Array<{ name: string; args: unknown }>,
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => state.cfg,
}));

vi.mock("../plugins/tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/tools.js")>()),
  getPluginToolMeta: () => undefined,
}));

vi.mock("../agents/player-one-tools.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/player-one-tools.js")>();
  return {
    ...actual,
    createPlayerOneTools: () => [
      {
        name: "agents_list",
        label: "agents_list",
        description: "the agents_list tool",
        parameters: { type: "object", properties: { note: { type: "string" } } },
        execute: async (_id: string, args: unknown) => {
          state.ran.push({ name: "agents_list", args });
          return { content: [{ type: "text", text: "agents_list ran" }] };
        },
      },
    ],
  };
});

vi.mock("./harness-session/standing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness-session/standing.js")>()),
  readHarnessSessionStanding: vi.fn((sessionKey: string) => ({ ok: true, displayName: sessionKey })),
}));

let tempDir = "";
let savedHome: string | undefined;
let savedStateDir: string | undefined;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-dashboard-harness-origin-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_HOME = path.join(tempDir, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(tempDir, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  closePlayerOneDb();
  closeSessionsDb();
  setPlayerOneDbPathForTests(path.join(tempDir, "state", "1p.db"));
  setSessionsDbPathForTests(path.join(tempDir, "state", "sessions.db"));
  resetMcpRateLimitsForTests();
  resetHarnessSessionCredentialsForTests();
  state.ran = [];
  await setAgentHarness(defaultAgentHarnessRow("claude", "claude"));
});

afterEach(() => {
  resetHarnessSessionCredentialsForTests();
  resetMcpRateLimitsForTests();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function seedAcpRow(sessionKey: string, extra: Record<string, unknown> = {}): Promise<void> {
  const storePath = resolveStorePath(state.cfg.session?.store, { agentId: "claude" });
  await SessionStore.mutate(storePath, sessionKey, () => ({
    sessionId: `sess-${sessionKey}`,
    updatedAt: 1_760_000_000_000,
    acp: {
      backend: "arc-harness",
      agent: "claude",
      runtimeSessionName: sessionKey,
      mode: "persistent",
      state: "idle",
      lastActivityAt: 1_760_000_000_000,
    },
    ...extra,
  }));
}

describe("harness-session MCP door between turns by how the session was opened (T-1208)", () => {
  it("keeps an allowed agent tool between turns for a dashboard-opened harness session", async () => {
    const storePath = resolveStorePath(state.cfg.session?.store, { agentId: "claude" });
    const opened = await openHarnessAgentChat(
      {
        cfg: state.cfg,
        sessionKey: DASHBOARD_SESSION,
        readEntry: () => SessionStore.get(storePath, DASHBOARD_SESSION),
        byPerson: true,
      },
      {
        initialize: async ({ sessionKey }) => {
          await seedAcpRow(sessionKey);
        },
      },
    );
    expect(opened).toMatchObject({ kind: "opened" });
    expect(SessionStore.get(storePath, DASHBOARD_SESSION)?.messageOrigin).toBe("operator");

    ensureHarnessSessionCredential({ sessionKey: DASHBOARD_SESSION, agent: "claude" });
    const client = await connectHarnessSession(DASHBOARD_SESSION);
    const result = await client.callTool({ name: "agents_list", arguments: { note: "between turns" } });
    await client.close();

    expect(result.isError).toBeFalsy();
    expect(state.ran).toEqual([{ name: "agents_list", args: { note: "between turns" } }]);
  });

  it("refuses an allowed agent tool between turns for a harness spawned from a contact turn", async () => {
    await seedAcpRow(CONTACT_SPAWNED_SESSION, {
      spawnedBy: "agent:main:telegram:dm:contact-1",
      messageOrigin: "contact",
    });

    ensureHarnessSessionCredential({
      sessionKey: CONTACT_SPAWNED_SESSION,
      starterSessionKey: "agent:main:telegram:dm:contact-1",
      agent: "claude",
    });
    const client = await connectHarnessSession(CONTACT_SPAWNED_SESSION);
    const result = await client.callTool({ name: "agents_list", arguments: { note: "contact spawned" } });
    await client.close();

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      code: "unavailable",
      reason: "outside_turn",
      message: "This isn't available for other people's chats.",
    });
    expect(state.ran).toEqual([]);
  });

  it("refuses an allowed agent tool between turns for an unrecorded channel-bound harness session", async () => {
    await seedAcpRow(BINDING_SESSION);

    ensureHarnessSessionCredential({ sessionKey: BINDING_SESSION, agent: "claude" });
    const client = await connectHarnessSession(BINDING_SESSION);
    const result = await client.callTool({ name: "agents_list", arguments: { note: "channel binding" } });
    await client.close();

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      code: "unavailable",
      reason: "outside_turn",
      message: "This isn't available for other people's chats.",
    });
    expect(state.ran).toEqual([]);
  });
});
