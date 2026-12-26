/**
 * Which account pays for dictation in a web chat that has not started. The page has the chat's key from the start and
 * nothing is stored under it before the first message, so the page sends the pool picked for the chat and the project
 * it will be filed under. Real stores and the real handler: only the list of listening models and the provider's socket
 * are doubled, and the key the socket is opened with says who pays.
 */
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withTempHome } from "../../../test/helpers/temp-home.js";
import { saveAuthProfileStore, type AuthProfileStore } from "../../agents/auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { resetRoutingDbDegradedWarnForTests } from "../../agents/routing/pool-fence-seen.js";
import { writeAccountPool, writeAgentPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { SessionStore } from "../../config/sessions.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject } from "../../projects/store.js";
import { cancelDictationSession } from "../../voice/dictation/sessions.js";
import type { LiveSttConnectParams } from "../../voice/dictation/types.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import { createVoiceDictationHandlers } from "./voice-dictation.js";

const DEFAULT_KEY = "fixture-default-key"; // secret-scan-ok: inert fixture
const G1_KEY = "fixture-g1-key"; // secret-scan-ok: inert fixture
const NEW_CHAT = "agent:main:aa:not-started";
const CONN = "conn-dictation";

type Client = GatewayRequestHandlerOptions["client"];

function client(scopes: string[], id: string, mode: string): Client {
  return { connId: CONN, connect: { scopes, client: { id, mode } } } as unknown as Client;
}

const OWNER = client(["operator.admin"], GATEWAY_CLIENT_IDS.WEBCHAT_UI, GATEWAY_CLIENT_MODES.WEBCHAT);
const NOT_OWNER = client(["operator.write"], GATEWAY_CLIENT_IDS.WEBCHAT_UI, GATEWAY_CLIENT_MODES.WEBCHAT);
const RUNTIME_BACKEND = client(["operator.admin"], GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, GATEWAY_CLIENT_MODES.BACKEND);

/** One OpenAI key in Default Pool and one in G1, both open to live listening. */
function seedAccountsAndPools(): void {
  const use = { allowed: true, by: "operator", at: "2026-12-06T00:00:00Z" } as const;
  const places = { places: { "live-voice": "routable" } } as const;
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      "openai:default": { type: "api_key", provider: "openai", key: DEFAULT_KEY },
      "openai:g1": { type: "api_key", provider: "openai", key: G1_KEY },
    },
    accountKindPlaces: { "openai:default": places, "openai:g1": places },
    arcUse: { "openai:default": use, "openai:g1": use },
  };
  saveAuthProfileStore(store);
  for (const [id, name] of [
    ["default", "Default Pool"],
    ["g1", "G1"],
  ]) {
    writeAccountPool({
      id,
      name,
      isDefault: id === "default",
      accountOrder: [`openai:${id}`],
      strategy: { kind: "inherit" },
    });
  }
}

/** The keys the provider's socket was opened with: who pays for this dictation (none when it was refused). */
async function payersOf(params: Record<string, unknown>, from: Client = OWNER): Promise<string[]> {
  const keys: string[] = [];
  const handlers = createVoiceDictationHandlers({
    resolveLanguage: () => undefined,
    createLiveSession: (opened: LiveSttConnectParams) => {
      keys.push(opened.apiKey);
      return { connect: async () => {}, sendPcm16: () => {}, commit: () => {}, close: () => {} };
    },
    routing: {
      resolveListeningCandidates: () => [{ provider: "openai", model: "listening-model", allowed: false }],
      resolveTranscriptionChain: () => [],
    },
  });
  const respond = vi.fn();
  await handlers["voice.dictation.start"]({
    params: { sessionKey: NEW_CHAT, agentId: "main", ...params },
    respond,
    client: from,
    context: { broadcastToConnIds: vi.fn() },
  } as unknown as GatewayRequestHandlerOptions);
  const started = respond.mock.calls[0]?.[1] as { dictationId?: string } | undefined;
  if (started?.dictationId) {
    cancelDictationSession({ connId: CONN, dictationId: started.dictationId });
  }
  return keys;
}

async function withStores(run: () => Promise<void>): Promise<void> {
  await withTempHome(
    async (home) => {
      recheckAuthSingleStoreEnabled();
      const stateDir = path.join(home, ".1p");
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
      seedAccountsAndPools();
      await run();
    },
    { env: { PLAYER_ONE_AUTH_SINGLE_STORE: "1" } },
  );
}

describe("who pays for dictation in a chat that has not started", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    setProvidersDbPathForTests(null);
    resetRoutingDbDegradedWarnForTests();
    recheckAuthSingleStoreEnabled();
  });

  it("the pool picked for the chat pays", async () => {
    await withStores(async () => {
      expect(await payersOf({ poolId: "g1" })).toEqual([G1_KEY]);
    });
  });

  it("the pool of the project the chat will be filed under pays when none was picked", async () => {
    await withStores(async () => {
      const project = createProject({ name: "Client work", defaultPoolId: "g1" });
      expect(await payersOf({ projectId: project.id })).toEqual([G1_KEY]);
    });
  });

  it("nobody pays while the pools of that project can't be read", async () => {
    await withStores(async () => {
      const project = createProject({ name: "Client work", allowedPools: ["g1"] });
      getPlayerOneDb().prepare("UPDATE projects SET allowed_pools_json = '{}' WHERE id = ?").run(project.id);
      expect(await payersOf({ projectId: project.id })).toEqual([]);
    });
  });

  it("the picked pool wins over the agent's own pool", async () => {
    await withStores(async () => {
      writeAgentPool("main", "g1");
      expect(await payersOf({ poolId: "default" })).toEqual([DEFAULT_KEY]);
    });
  });

  it("with nothing picked, the agent's own pool pays, else Default Pool", async () => {
    await withStores(async () => {
      expect(await payersOf({})).toEqual([DEFAULT_KEY]);
      writeAgentPool("main", "g1");
      expect(await payersOf({})).toEqual([G1_KEY]);
    });
  });

  it("a stored chat's own pool pays, whatever pool or project the page sends", async () => {
    await withStores(async () => {
      const project = createProject({ name: "Client work", defaultPoolId: "g1" });
      await SessionStore.upsert(resolveStorePath(undefined, { agentId: "main" }), NEW_CHAT, {
        sessionId: "stored-chat",
        updatedAt: Date.now(),
        poolId: "default",
        poolAssignedBy: "operator",
      });
      expect(await payersOf({ poolId: "g1", projectId: project.id })).toEqual([DEFAULT_KEY]);
    });
  });

  it("a pool the page sends does not count while the chat's record cannot be read", async () => {
    await withStores(async () => {
      vi.spyOn(SessionStore, "getStrict").mockReturnValue({ state: "unavailable" });
      expect(await payersOf({ poolId: "g1" })).toEqual([DEFAULT_KEY]);
    });
  });

  it("a picked pool that is gone refuses, and never falls back to another pool", async () => {
    await withStores(async () => {
      expect(await payersOf({ poolId: "deleted-pool" })).toEqual([]);
    });
  });

  it.each([
    ["a connection without the owner's rights", NOT_OWNER],
    ["the runtime's own backend client", RUNTIME_BACKEND],
  ])("a pool or project sent by %s changes nothing", async (_label, from) => {
    await withStores(async () => {
      const project = createProject({ name: "Client work", defaultPoolId: "g1" });
      const without = await payersOf({}, from);
      expect(without).not.toContain(G1_KEY);
      expect(await payersOf({ poolId: "g1" }, from)).toEqual(without);
      expect(await payersOf({ projectId: project.id }, from)).toEqual(without);
    });
  });
});
