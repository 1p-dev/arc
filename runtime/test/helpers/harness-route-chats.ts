/**
 * Harness chats asking Arc's endpoint for a model, on its four routes, over real stores and the real model lookup: what
 * the person reads is the route's own answer. Only the provider is a stand-in (`fetch`), which refuses every call.
 *
 * A test using it replaces `plugins/providers.runtime.js` first, so that no plugin is loaded.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  holdHarnessTurnOrigin,
  resetHarnessTurnOriginsForTests,
} from "../../src/acp/control-plane/harness-turn-origin.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../../src/agents/agent-harness/store.js";
import { recheckAuthSingleStoreEnabled } from "../../src/agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../../src/agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../src/agents/auth-profiles/types.js";
import { setProvidersDbPathForTests, upsertProvider } from "../../src/agents/providers/store.js";
import { type AccountPoolWrite, deleteAccountPool, writeAccountPool } from "../../src/agents/routing/pools-store.js";
import { openRoutingStoreHandle, setRoutingDbPathForTests } from "../../src/agents/routing/store.js";
import { resolveStorePath, SessionStore } from "../../src/config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../src/config/sessions/sessions-db.js";
import type { SessionEntry } from "../../src/config/sessions/types.js";
import { createApiKey } from "../../src/gateway/api-keys-store.js";
import { credentialIdentity } from "../../src/gateway/harness-pool/credential-identity.js";
import { writeHarnessPoolRecord } from "../../src/gateway/harness-pool/list-store.js";
import { forgetStickyAccountsForTests } from "../../src/gateway/harness-pool/sticky.js";
import {
  handleProtocolProxyAnthropicCountTokensRequest,
  handleProtocolProxyAnthropicForwardRequest,
} from "../../src/gateway/protocol-proxy-anthropic-strict.js";
import { handleProtocolProxyAnthropicMessagesRequest } from "../../src/gateway/protocol-proxy-anthropic.js";
import {
  handleProtocolProxyChatRequest,
  handleProtocolProxyModelsRequest,
  handleProtocolProxyResponsesRequest,
} from "../../src/gateway/protocol-proxy-openai.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../src/player-one-db/database.js";
import { insertSeatKeyRow } from "../../src/seat-keys/store.js";
import { createSessionTarget } from "../../src/sessions/session-target.js";

export const CLAUDE = "claude-sonnet-5-5";
export const CLAUDE_ACCOUNT = "anthropic:a1";
export const OTHER_ACCOUNT = "openai:oa1";
const POOL = "studio";

const messages = [{ role: "user", content: "hi" }];
const claudeId = (model: string) => (model.includes("/") ? model : `anthropic/${model}`);
export const ROUTES = {
  "chat completions": (req: IncomingMessage, res: ServerResponse, opts: never) =>
    handleProtocolProxyChatRequest(req, res, opts),
  responses: (req: IncomingMessage, res: ServerResponse, opts: never) =>
    handleProtocolProxyResponsesRequest(req, res, opts),
  "anthropic-any": (req: IncomingMessage, res: ServerResponse, opts: never) =>
    handleProtocolProxyAnthropicMessagesRequest(req, res, opts),
  anthropic: (req: IncomingMessage, res: ServerResponse, opts: never) =>
    handleProtocolProxyAnthropicForwardRequest(req, res, opts),
} as const;
export type Route = keyof typeof ROUTES;
export const ALL_ROUTES = Object.keys(ROUTES) as Route[];

/** How a chat comes to its pool, or to its harness's own list. */
export const CHATS = {
  "a coder's chat on a pool picked for it": { agentId: "wren", row: { poolId: POOL, poolAssignedBy: "operator" } },
  "a coder's chat on its harness's pool": { agentId: "wren", harnessPool: POOL },
  "an ordinary agent's chat on a harness": {
    agentId: "planner",
    row: { poolId: POOL, poolAssignedBy: "operator" },
  },
  "a coder's chat on its harness's own list": { agentId: "wren", ownList: true },
} as const satisfies Record<
  string,
  { agentId: string; row?: Partial<SessionEntry>; harnessPool?: string; ownList?: true }
>;
export type Chat = keyof typeof CHATS;
export const POOL_CHATS = (Object.keys(CHATS) as Chat[]).filter((chat) => !("ownList" in CHATS[chat]));

const changePool = (over: Partial<AccountPoolWrite> = {}) =>
  writeAccountPool({
    id: POOL,
    name: "Studio",
    isDefault: false,
    accountOrder: [CLAUDE_ACCOUNT, OTHER_ACCOUNT],
    strategy: { kind: "inherit" },
    ...over,
  });
const damage = (column: "account_order_json" | "allowed_harnesses_json") => {
  const handle = openRoutingStoreHandle();
  handle?.db.prepare(`UPDATE account_pools SET ${column} = ? WHERE id = ?`).run("{bad", POOL);
  handle?.bump();
};
/** What is wrong with the pool as a whole. */
export const POOL_STATES = {
  deleted: () => deleteAccountPool(POOL),
  "Chat switched off": () => changePool({ disabledKinds: { chat: true } }),
  "harness not allowed": () => changePool({ allowedHarnesses: ["codex"] }),
  "Allowed harnesses damaged": () => damage("allowed_harnesses_json"),
  "account list damaged": () => damage("account_order_json"),
} as const;
export type PoolState = keyof typeof POOL_STATES;
export const ALL_POOL_STATES = Object.keys(POOL_STATES) as PoolState[];

export type Answer = { status: number; message: string; body: Record<string, unknown> };

function request(body: unknown): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.url = "/proxy";
  req.headers = { "content-type": "application/json" };
  req.push(JSON.stringify(body));
  req.complete = true;
  req.push(null);
  return req;
}

function response(): { res: ServerResponse; answer: () => Answer } {
  let raw = "";
  const headers = new Map<string, unknown>();
  const stub = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader: (name: string, value: unknown) => (headers.set(name.toLowerCase(), value), stub),
    getHeader: (name: string) => headers.get(name.toLowerCase()),
    write: (chunk: string | Uint8Array) => {
      raw += Buffer.from(chunk as Uint8Array).toString("utf8");
      return true;
    },
    end: (chunk?: string | Uint8Array) => {
      raw += chunk === undefined ? "" : Buffer.from(chunk as Uint8Array).toString("utf8");
      stub.headersSent = true;
      stub.writableEnded = true;
      return stub;
    },
    on: () => stub,
    once: () => stub,
    off: () => stub,
    removeListener: () => stub,
    destroy: () => ((stub.destroyed = true), stub),
  };
  return {
    res: stub as unknown as ServerResponse,
    answer: () => {
      const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
      const message = (body.error as { message?: string } | undefined)?.message ?? "";
      return { status: stub.statusCode, message, body };
    },
  };
}

export function createHarnessRouteChats() {
  let directory = "";
  let chats = 0;
  const savedEnv = { ...process.env };
  const savedFetch = globalThis.fetch;
  const send = async (
    route: (req: IncomingMessage, res: ServerResponse, opts: never) => Promise<void>,
    key: { id: string; name: string },
    body: unknown,
  ): Promise<Answer> => {
    const out = response();
    await route(request(body), out.res, { cfg: {}, apiKey: key } as never);
    return out.answer();
  };
  const world = {
    /** The calls that went to a provider. */
    sent: [] as string[],
    async setUp() {
      directory = mkdtempSync(join(tmpdir(), "harness-route-chats-"));
      process.env.PLAYER_ONE_STATE_DIR = directory;
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.OPENAI_API_KEY;
      recheckAuthSingleStoreEnabled();
      setPlayerOneDbPathForTests(join(directory, "1p.db"));
      setRoutingDbPathForTests(join(directory, "routing.db"));
      setSessionsDbPathForTests(join(directory, "sessions.db"));
      setProvidersDbPathForTests(join(directory, "providers.db"));
      forgetStickyAccountsForTests();
      world.sent = [];
      globalThis.fetch = (async (url: unknown) => {
        world.sent.push(String(url instanceof Request ? url.url : url));
        const error = { type: "error", error: { type: "invalid_request_error", message: "the provider's own words" } };
        return new Response(JSON.stringify(error), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          [CLAUDE_ACCOUNT]: { type: "api_key", provider: "anthropic", key: "sk-ant-a1-fixture" }, // secret-scan-ok: test fixture
          [OTHER_ACCOUNT]: { type: "api_key", provider: "openai", key: "sk-openai-oa1-fixture" }, // secret-scan-ok: test fixture
        },
        accountPlace: { [CLAUDE_ACCOUNT]: "routable", [OTHER_ACCOUNT]: "routable" },
      };
      const agentDir = join(directory, "agents", "main", "agent");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, "auth-profiles.json"), JSON.stringify(store));
      clearRuntimeAuthProfileStoreSnapshots();
      world.defaultPool([CLAUDE_ACCOUNT, OTHER_ACCOUNT]);
      changePool();
      await setAgentHarness(defaultAgentHarnessRow("wren", "claude"));
    },
    tearDown() {
      globalThis.fetch = savedFetch;
      resetHarnessTurnOriginsForTests();
      forgetStickyAccountsForTests();
      clearRuntimeAuthProfileStoreSnapshots();
      closeSessionsDb();
      setSessionsDbPathForTests(null);
      closePlayerOneDb();
      setPlayerOneDbPathForTests(null);
      setRoutingDbPathForTests(null);
      setProvidersDbPathForTests(null);
      process.env = { ...savedEnv };
      recheckAuthSingleStoreEnabled();
      rmSync(directory, { recursive: true, force: true });
    },
    defaultPool: (accountOrder: string[]) =>
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder,
        strategy: { kind: "inherit" },
      }),
    changePool,
    /** The operator switches Anthropic off on Accounts. */
    switchAnthropicOff: () =>
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: false, discovery: false }, "operator"),
    /** The pools' store can't be opened. */
    closePools: () => setRoutingDbPathForTests(directory),
    /** A running chat on Claude Code with its key, its turn the operator's own or somebody's from outside. */
    async chat(kind: Chat, reader: "owner" | "outsider" = "owner", row: Partial<SessionEntry> = {}) {
      const setUp: { agentId: string; row?: Partial<SessionEntry>; harnessPool?: string; ownList?: true } = CHATS[kind];
      const { agentId } = setUp;
      const sessionKey = `agent:${agentId}:acp:11111111-2222-4333-8444-${String(++chats).padStart(12, "0")}`;
      if (setUp.harnessPool) {
        writeHarnessPoolRecord("claude", { accounts: [], poolId: setUp.harnessPool });
      }
      if (setUp.ownList) {
        // A yes holds only for the key it was given to.
        const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
        const listed = (profileId: string) => {
          const fingerprint = credentialIdentity(store, profileId);
          return { profileId, yes: { at: 1, via: "page" as const, phrase: "pay_per_use" as const, fingerprint } };
        };
        writeHarnessPoolRecord("claude", { accounts: [listed(CLAUDE_ACCOUNT), listed(OTHER_ACCOUNT)] });
      }
      const target = createSessionTarget({
        sessionKey,
        agentId,
        kind: "harness",
        harness: "claude",
        place: { kind: "gateway" },
        recordedAt: 1,
      });
      if (!target.ok) {
        throw new Error(target.error);
      }
      await SessionStore.upsert(resolveStorePath(undefined, { agentId }), sessionKey, {
        sessionId: `sid-${chats}`,
        updatedAt: 1,
        acp: {
          backend: "arc",
          agent: "claude",
          runtimeSessionName: "run",
          mode: "persistent",
          state: "idle",
          lastActivityAt: 1,
        },
        sessionTarget: target.target,
        ...setUp.row,
        ...row,
      });
      const { record } = createApiKey({ name: `seat-${chats}` });
      await insertSeatKeyRow({
        keyId: record.id,
        claimId: `claim-${record.id}`,
        resource: "harness:claude",
        sessionKey,
        agentId,
        projectId: "default",
        vaultItemId: "",
        createdAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
      });
      const outside = reader === "outsider";
      holdHarnessTurnOrigin({
        sessionKey,
        runId: `run-${chats}`,
        origin: { origin: outside ? "direct" : "operator", passedOn: false },
        personsOwnChat: !outside,
        useContext: { unattended: false, outside },
      });
      return { id: record.id, name: record.name };
    },
    appKey(): { id: string; name: string } {
      const { record } = createApiKey({ name: "app", poolId: POOL });
      return { id: record.id, name: record.name };
    },
    ask: async (key: { id: string; name: string }, route: Route, model: string = CLAUDE): Promise<Answer> =>
      await send(
        ROUTES[route],
        key,
        route === "responses"
          ? { model: claudeId(model), input: "hi" }
          : { model: route === "anthropic" ? model : claudeId(model), max_tokens: 16, messages },
      ),
    countTokens: async (key: { id: string; name: string }): Promise<Answer> =>
      await send((req, res, opts) => handleProtocolProxyAnthropicCountTokensRequest(req, res, opts), key, {
        model: CLAUDE,
        messages,
      }),
    async listModels(key: { id: string }): Promise<Answer> {
      const out = response();
      await handleProtocolProxyModelsRequest(out.res, { cfg: {}, apiKey: key });
      return out.answer();
    },
  };
  return world;
}
