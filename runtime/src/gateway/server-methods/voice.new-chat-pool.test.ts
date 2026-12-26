/**
 * A call that opens a new chat names no chat, and that chat's account pool is stored only after the call's voice
 * accounts are chosen. So the page sends the pool picked for it and the project it will be filed under, and both the
 * call button's check and the call's start answer for that pool. Real stores and the real handlers.
 */
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withTempHome } from "../../../test/helpers/temp-home.js";
import { saveAuthProfileStore } from "../../agents/auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { resetRoutingDbDegradedWarnForTests } from "../../agents/routing/pool-fence-seen.js";
import { writeAccountPool, writeAgentPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject } from "../../projects/store.js";
import { endVoiceSession } from "../../voice/sessions.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import { voiceHandlers } from "./voice.js";

const client = (scopes: string[]) => ({
  connId: "conn-call",
  connect: { scopes, client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, mode: GATEWAY_CLIENT_MODES.WEBCHAT } },
});
const OWNER = client(["operator.admin"]);
const NOT_OWNER = client(["operator.write"]);

type Answer = { ok: boolean; payload?: Record<string, unknown>; message?: string };

async function ask(method: string, params: Record<string, unknown>, from: unknown): Promise<Answer> {
  let answer: Answer = { ok: false };
  await voiceHandlers[method]({
    params: { agentId: "main", ...params },
    client: from,
    respond(ok: boolean, payload?: Record<string, unknown>, error?: { message?: string }) {
      answer = { ok, payload, message: error?.message };
    },
  } as never);
  return answer;
}

/** Whether the call button finds OpenAI connected for the new chat. */
async function buttonFinds(params: Record<string, unknown>, from: unknown = OWNER): Promise<boolean> {
  const { payload } = await ask("voice.connections", params, from);
  const providers = (payload?.providers ?? []) as Array<{ provider: string; connected: boolean }>;
  return providers.some((entry) => entry.provider === "openai" && entry.connected);
}

/** The account the started call listens on, or the refusal. */
async function callOn(params: Record<string, unknown>, from: unknown = OWNER): Promise<string | undefined> {
  const { ok, payload, message } = await ask("voice.session.start", { deferPrime: true, ...params }, from);
  if (!ok) {
    return `refused: ${message}`;
  }
  const session = payload?.session as { sttCredentialId?: string; sessionKey: string };
  endVoiceSession({ sessionKey: session.sessionKey });
  return session.sttCredentialId;
}

/** OpenAI's one account is G1's; Default Pool holds none. */
async function withStores(run: () => Promise<void>): Promise<void> {
  await withTempHome(
    async (home) => {
      recheckAuthSingleStoreEnabled();
      const stateDir = path.join(home, ".1p");
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
      saveAuthProfileStore({
        version: 1,
        profiles: { "openai:g1": { type: "api_key", provider: "openai", key: "fixture-g1-key" } }, // secret-scan-ok
        accountKindPlaces: { "openai:g1": { places: { "live-voice": "routable" } } },
      });
      const inherit = { strategy: { kind: "inherit" as const } };
      writeAccountPool({ ...inherit, id: "default", name: "Default Pool", isDefault: true, accountOrder: [] });
      writeAccountPool({ ...inherit, id: "g1", name: "G1", isDefault: false, accountOrder: ["openai:g1"] });
      await run();
    },
    { env: { PLAYER_ONE_AUTH_SINGLE_STORE: "1" } },
  );
}

describe("a call that opens a new chat", () => {
  afterEach(() => {
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    setProvidersDbPathForTests(null);
    resetRoutingDbDegradedWarnForTests();
    recheckAuthSingleStoreEnabled();
  });

  it("starts on the pool picked for the chat, though Default Pool has no voice account", async () => {
    await withStores(async () => {
      expect(await buttonFinds({ poolId: "g1" })).toBe(true);
      expect(await callOn({ poolId: "g1" })).toBe("openai:g1");
    });
  });

  it("starts on the pool of the project the chat is filed under, or of its agent", async () => {
    await withStores(async () => {
      const project = createProject({ name: "Client work", defaultPoolId: "g1" });
      expect(await buttonFinds({ projectId: project.id })).toBe(true);
      expect(await callOn({ projectId: project.id })).toBe("openai:g1");
      writeAgentPool("main", "g1");
      expect(await buttonFinds({})).toBe(true);
      expect(await callOn({})).toBe("openai:g1");
    });
  });

  it("stays on the pool of the project its chat is filed under when a reconnect names only the call", async () => {
    await withStores(async () => {
      const project = createProject({ name: "Client work", defaultPoolId: "g1" });
      const callId = "call-reconnect";
      const first = await ask("voice.session.start", { deferPrime: true, callId, projectId: project.id }, OWNER);
      expect(first.ok).toBe(true);
      expect(await buttonFinds({ callId })).toBe(true);
      expect(await callOn({ callId })).toBe("openai:g1");
    });
  });

  it("is refused with words, never moved to another pool, when the chat's pool has no voice account", async () => {
    await withStores(async () => {
      writeAgentPool("main", "g1");
      expect(await buttonFinds({ poolId: "default" })).toBe(false);
      expect(await callOn({ poolId: "default" })).toContain("Default Pool has no voice account");
      expect(await callOn({ poolId: "deleted-pool" })).toContain("refused:");
    });
  });

  it("is refused while the pools of the chat's project can't be read", async () => {
    await withStores(async () => {
      const project = createProject({ name: "Client work", allowedPools: ["g1"] });
      getPlayerOneDb().prepare("UPDATE projects SET allowed_pools_json = '{}' WHERE id = ?").run(project.id);
      expect(await buttonFinds({ projectId: project.id })).toBe(false);
      expect(await callOn({ projectId: project.id })).toContain("Could not read the account pools");
    });
  });

  it("takes a picked pool from the owner's own connection only", async () => {
    await withStores(async () => {
      expect(await buttonFinds({ poolId: "g1" }, NOT_OWNER)).toBe(false);
      expect(await callOn({ poolId: "g1" }, NOT_OWNER)).toContain("refused:");
    });
  });
});
