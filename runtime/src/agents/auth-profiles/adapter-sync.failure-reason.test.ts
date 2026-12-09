// T-1209 (Example Org, 9 Dec 2026): a router whose management API could not be read synced no accounts, and the card
// said only "0 synced accounts". The sync now records why, and `routers.panel.status` reports it:
// - a sign-in proxy in front of the management API (302 to Pocket ID, or an HTML page) -> redirect_to_signin;
// - the router refusing the key (401 `{"error":"invalid management key"}`) -> key_refused, then nothing more is sent
//   with that key (the 24 h hold of `management-hold.ts`, router-accounts plan 01 line 9) until another key is linked;
// - no answer -> unreachable; no management key linked -> no_key.
// The real CLIProxyAPI adapter and the real guarded fetch run against a local fake router: never a live one.
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../../../extensions/cliproxy/src/virtual-account-errors.js";
import { ADMIN_SCOPE } from "../../gateway/method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../../gateway/protocol/client-info.js";
import {
  guardRouterManagementFetch,
  resetRouterManagementHoldsForTests,
} from "../../gateway/router-panel/management-hold.js";
import { createRouterPanelRpcHandlers, type RouterPanelStatusResponse } from "../../gateway/router-panel/rpc.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import { readRouterSyncFailure, resetRouterSyncFailuresForTests } from "../providers/router-sync-failure.js";
import type { ProviderRecord } from "../providers/store.js";
import { clearAdapterSnapshotsForTests } from "../providers/virtual-account-adapter.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";
import { syncAdapterAccounts } from "./adapter-sync.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./store.js";

type Answer = "redirect" | "html" | "refused" | "missing" | "hang" | "ok";

const GOOD_KEY = "fixture-good-management-key"; // secret-scan-ok: inert fixture
const BAD_KEY = "fixture-wrong-management-key"; // secret-scan-ok: inert fixture

/** A fake CLIProxyAPI whose management API answers as told; counts every management request it gets. */
async function startRouter(): Promise<{
  root: string;
  answer: { now: Answer };
  hits: Array<{ path: string; auth: string }>;
  close: () => Promise<void>;
}> {
  const answer = { now: "ok" as Answer };
  const hits: Array<{ path: string; auth: string }> = [];
  const server = http.createServer((req, res) => {
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    hits.push({ path: req.url ?? "", auth });
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify(body));
    };
    switch (answer.now) {
      case "redirect":
        res.writeHead(302, { location: "https://id.example.test/login?redirect=/v0/management", connection: "close" });
        res.end();
        return;
      case "html":
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" });
        res.end("<!doctype html><title>Sign in</title>");
        return;
      case "refused":
        json(401, { error: "invalid management key" });
        return;
      case "missing":
        json(401, { error: "missing management key" });
        return;
      case "hang":
        return; // never answers; the sync's timeout ends it
      case "ok":
        if (auth !== `Bearer ${GOOD_KEY}`) {
          json(401, { error: "invalid management key" });
          return;
        }
        json(200, { files: [] });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("expected TCP address");
  }
  return {
    root: `http://127.0.0.1:${address.port}`,
    answer,
    hits,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

let tmpDir = "";
let agentDir = "";
let router: Awaited<ReturnType<typeof startRouter>>;
let linkedItem: string | undefined;
let linkedKey = BAD_KEY;
let prevSingleStore: string | undefined;

function record(): ProviderRecord {
  return {
    id: "cliproxy",
    type: "cliproxy",
    baseUrl: `${router.root}/v1`,
    api: "openai-completions",
    enabled: true,
    discovery: true,
    position: 0,
    meta: linkedItem ? { routerPanel: { managementKeyVaultItemId: linkedItem } } : {},
  } as ProviderRecord;
}

async function sync(): Promise<void> {
  await syncAdapterAccounts({
    provider: "cliproxy",
    agentDir,
    adapter: createCliProxyVirtualAccountAdapter(),
    getProvider: () => record(),
    resolveManagementKey: async () => ({ ok: true, secret: linkedKey, routerRoot: router.root }), // secret-scan-ok: fixture
    // The adapter's own read timeout is 15 s; the hang case needs an answer sooner than vitest's.
    fetchFn: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(1_000) }),
  });
}

async function panelStatus(): Promise<RouterPanelStatusResponse | undefined> {
  const handlers = createRouterPanelRpcHandlers({
    resolveRouterOrigin: () => undefined,
    getProvider: () => record(),
    validateVaultItem: async (id) => ({ ok: true, item: { id, name: "management key" } }),
    readAccounts: () => undefined,
  });
  let payload: RouterPanelStatusResponse | undefined;
  await handlers["routers.panel.status"]({
    params: { instanceId: "cliproxy" },
    respond: (_ok: boolean, out?: RouterPanelStatusResponse) => {
      payload = out;
    },
    client: {
      connect: {
        role: "operator",
        scopes: [ADMIN_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
      },
    } as unknown as GatewayClient,
    context: {} as never,
    req: { type: "req", id: "1", method: "routers.panel.status" },
    isWebchatConnect: () => false,
  } as never);
  return payload;
}

beforeEach(async () => {
  prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-sync-failure-reason-"));
  agentDir = path.join(tmpDir, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          keyRef: { source: "vault", provider: "player-one", id: "item-client" },
        },
      },
    }),
    "utf8",
  );
  setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
  clearRuntimeAuthProfileStoreSnapshots();
  router = await startRouter();
  linkedItem = "item-management-1";
  linkedKey = BAD_KEY;
});

afterEach(async () => {
  await router.close();
  resetRouterManagementHoldsForTests();
  resetRouterSyncFailuresForTests();
  clearCliProxyConnectionHealth();
  clearAdapterSnapshotsForTests();
  clearRuntimeAuthProfileStoreSnapshots();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  if (prevSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("a router's account sync says why it could not read the management API", () => {
  it("a 302 to a sign-in page reads as redirect_to_signin", async () => {
    router.answer.now = "redirect";
    await sync();
    expect((await panelStatus())?.syncFailure).toBe("redirect_to_signin");
  });

  it("an HTML page where JSON was expected reads as redirect_to_signin", async () => {
    router.answer.now = "html";
    await sync();
    expect((await panelStatus())?.syncFailure).toBe("redirect_to_signin");
  });

  it("401 invalid management key reads as key_refused", async () => {
    router.answer.now = "refused";
    await sync();
    expect((await panelStatus())?.syncFailure).toBe("key_refused");
  });

  it("401 missing management key reads as key_refused", async () => {
    router.answer.now = "missing";
    await sync();
    expect((await panelStatus())?.syncFailure).toBe("key_refused");
  });

  it("no answer reads as unreachable", async () => {
    router.answer.now = "hang";
    await sync();
    expect((await panelStatus())?.syncFailure).toBe("unreachable");
  });

  it("no management key linked reads as no_key, and nothing is sent", async () => {
    linkedItem = undefined;
    await sync();
    expect(router.hits).toEqual([]);
    expect((await panelStatus())?.syncFailure).toBe("no_key");
  });

  it("a read that works says nothing", async () => {
    linkedKey = GOOD_KEY;
    await sync();
    expect((await panelStatus())?.syncFailure).toBeUndefined();
  });

  it("a key another read already got refused (discovery, usage) reads as key_refused, with nothing sent by the sync", async () => {
    // The shared hold, set by some other management read meeting the 401 first.
    const other = guardRouterManagementFetch({ provider: "cliproxy", managementKey: BAD_KEY, fetchFn: fetch });
    router.answer.now = "refused";
    await other.fetchFn(`${router.root}/v0/management/auth-files`);
    expect(other.heldUntil()).toBeDefined();
    const sentBefore = router.hits.length;

    await sync();

    expect(router.hits).toHaveLength(sentBefore);
    expect((await panelStatus())?.syncFailure).toBe("key_refused");
  });

  it("the same key reading again after a failure clears the reason", async () => {
    linkedKey = GOOD_KEY;
    router.answer.now = "hang";
    await sync();
    expect((await panelStatus())?.syncFailure).toBe("unreachable");

    router.answer.now = "ok";
    await sync();
    expect((await panelStatus())?.syncFailure).toBeUndefined();
  });

  it("a refused key is not sent again; a newly linked key is tried at once and clears the reason", async () => {
    router.answer.now = "refused";
    await sync();
    expect(router.hits).toHaveLength(1);

    // Background sync, Sync and discovery-driven reads all reach the same guarded read: nothing more goes out.
    router.answer.now = "ok";
    await sync();
    await sync();
    expect(router.hits).toHaveLength(1);
    expect((await panelStatus())?.syncFailure).toBe("key_refused");

    // The operator links another key: its first read goes out, works, and the reason is gone.
    linkedItem = "item-management-2";
    linkedKey = GOOD_KEY;
    expect(readRouterSyncFailure("cliproxy", linkedItem)).toBeUndefined();
    await sync();
    expect(router.hits).toHaveLength(2);
    expect(router.hits[1]?.auth).toBe(`Bearer ${GOOD_KEY}`);
    expect((await panelStatus())?.syncFailure).toBeUndefined();
  });
});
