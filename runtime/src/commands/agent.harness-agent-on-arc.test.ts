import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { withTempHome } from "../../test/helpers/temp-home.js";
import "../cron/isolated-agent.mocks.js";
import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import * as authProfilesModule from "../agents/auth-profiles.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import {
  closeRoutingStore,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
  writeRoutingTable,
} from "../agents/routing/store.js";
import { dispatchReplyFromConfig } from "../auto-reply/reply/dispatch-from-config.js";
import type { ReplyDispatcher } from "../auto-reply/reply/reply-dispatcher.js";
import { buildTestCtx } from "../auto-reply/reply/test-ctx.js";
import type { PlayerOneConfig } from "../config/config.js";
import * as configModule from "../config/config.js";
import { clearSessionStoreCacheForTest, type SessionEntry } from "../config/sessions.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import type { RuntimeEnv } from "../runtime.js";
import { createSessionTarget } from "../sessions/session-target.js";
import { agentCommand } from "./agent.js";

/** A harness agent's chat stored on Arc, from its row to the run that answers it, by each way a message arrives. */

vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin]);

vi.mock("../agents/command/session-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/command/session-store.js")>()),
  updateSessionStoreAfterAgentRun: vi.fn(async () => undefined),
}));

const runtime: RuntimeEnv = {
  log: vi.fn(),
  error: vi.fn(),
  exit: vi.fn(() => {
    throw new Error("exit");
  }),
};

const MODEL = "anthropic/claude-sonnet-4-6";
const KEY = "agent:coder-a:aa:on-arc";
const ACCOUNTS = { default: "anthropic:shared", team: "anthropic:team", "claude-own": "anthropic:harness" };

async function withChatOnArc(row: Partial<SessionEntry>, run: (cfg: PlayerOneConfig) => Promise<void>): Promise<void> {
  await withTempHome(async (home) => {
    const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
    fs.mkdirSync(stateDir, { recursive: true });
    setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
    setProvidersDbPathForTests(path.join(home, "providers.db"));
    if (!getProvider("anthropic")) {
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    }
    const target = createSessionTarget({ sessionKey: KEY, agentId: "coder-a", kind: "native", harness: "arc" });
    if (!target.ok) {
      throw new Error(target.error);
    }
    const storePath = path.join(home, "sessions.json");
    const entry = { sessionId: "s-on-arc", updatedAt: Date.now(), sessionTarget: target.target, ...row };
    fs.writeFileSync(storePath, JSON.stringify({ [KEY]: entry }));
    const cfg = {
      acp: { enabled: true, dispatch: { enabled: true } },
      agents: {
        defaults: { workspace: path.join(home, "player-one"), models: { [MODEL]: {} } },
        list: [{ id: "main" }, { id: "coder-a" }],
      },
      session: { store: storePath, mainKey: "main" },
    } as PlayerOneConfig;
    vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
    const ids = Object.values(ACCOUNTS);
    const store: authProfilesModule.AuthProfileStore = {
      version: 1,
      profiles: Object.fromEntries(ids.map((id) => [id, { type: "api_key", provider: "anthropic", key: "fixture" }])),
      accountPlace: Object.fromEntries(ids.map((id) => [id, "routable"])),
    };
    authProfilesModule.saveAuthProfileStore(store);
    authProfilesModule.saveAuthProfileStore(store, resolveAgentDir(cfg, "coder-a"));
    for (const [id, account] of Object.entries(ACCOUNTS)) {
      writeAccountPool({
        id,
        name: id,
        isDefault: id === "default",
        accountOrder: [account],
        strategy: { kind: "inherit" },
      });
    }
    // The agent's own harness has a pool of its own, which pays for its chats there and not for one on Arc.
    writeHarnessPoolValue("claude", { poolId: "claude-own", accounts: [] });
    writeRoutingTable({ default: { models: [MODEL] } });
    await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
    flushRouterCaches();
    await run(cfg);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  clearSessionStoreCacheForTest();
  vi.mocked(loadModelCatalog).mockResolvedValue([
    { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 200_000 },
  ]);
  vi.mocked(runEmbeddedPiAgent).mockResolvedValue({
    payloads: [{ text: "done" }],
    meta: { durationMs: 1, agentMeta: { sessionId: "s-on-arc", provider: "anthropic", model: "claude-sonnet-4-6" } },
  });
});

afterEach(() => {
  closeRoutingStore();
  closePlayerOneDb();
  setRoutingDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
  clearSessionStoreCacheForTest();
});

describe("a harness agent's chat stored on Arc", () => {
  it.each([
    { name: "Default Pool when it has none of its own", row: {}, poolId: "default" as const },
    {
      name: "the pool the operator gave the chat",
      row: { poolId: "team", poolAssignedBy: "operator" as const },
      poolId: "team" as const,
    },
  ])("runs a message given to the agent command on Arc, paid from $name", async ({ row, poolId }) => {
    await withChatOnArc(row, async () => {
      await agentCommand(
        { message: "hello", sessionKey: KEY, senderIsOwner: true, ownerAuthoritySource: "connection" },
        runtime,
      );
      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
      const run = vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0];
      expect(run?.poolId ?? "default").toBe(poolId);
      expect(run).toMatchObject({
        sessionKey: KEY,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        authProfileId: ACCOUNTS[poolId],
      });
    });
  });

  it.each(["hello", "/status"])("gives %s typed in the chat to Arc's own reply", async (body) => {
    await withChatOnArc({}, async (cfg) => {
      const sendFinalReply = vi.fn(() => true);
      const dispatcher: ReplyDispatcher = {
        sendToolResult: vi.fn(() => true),
        sendBlockReply: vi.fn(() => true),
        sendFinalReply,
        waitForIdle: vi.fn(async () => {}),
        getQueuedCounts: vi.fn(() => ({ tool: 0, block: 0, final: 0 })),
        markComplete: vi.fn(),
      };
      const replyResolver = vi.fn(async (_ctx: unknown, _options?: Record<string, unknown>) => ({ text: "from Arc" }));
      await dispatchReplyFromConfig({
        ctx: buildTestCtx({
          Provider: "webchat",
          Surface: "webchat",
          SessionKey: KEY,
          Body: body,
          BodyForAgent: body,
          BodyForCommands: body,
          CommandAuthorized: true,
          SessionOwnerAuthority: true,
        }),
        cfg,
        dispatcher,
        replyResolver: replyResolver as never,
      });
      expect(replyResolver).toHaveBeenCalledTimes(1);
      expect(replyResolver.mock.calls[0]?.[1]).not.toHaveProperty("onHandToHarness");
      expect(replyResolver.mock.calls[0]?.[1]).not.toHaveProperty("onHandSkillToHarness");
      expect(sendFinalReply).toHaveBeenCalledWith(expect.objectContaining({ text: "from Arc" }));
    });
  });

  it("is refused to a harness session", async () => {
    await withChatOnArc({}, async (cfg) => {
      const manager = getAcpSessionManager();
      expect(manager.resolveSession({ cfg, sessionKey: KEY }).kind).toBe("native");
      await expect(
        manager.runTurn({ cfg, sessionKey: KEY, text: "hello", mode: "prompt", requestId: "req-on-arc" }),
      ).rejects.toMatchObject({ code: "ACP_SESSION_INIT_FAILED" });
    });
  });
});
