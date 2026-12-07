import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../../../extensions/cliproxy/src/virtual-account-errors.js";
import type { RouterVaultValidationResult } from "../../gateway/router-panel/vault-key.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import type { ProviderRecord } from "../providers/store.js";

// T-1206: rotating a router's client key left a two-minute window on 6 Dec 2026 where the router answered
// `401 Invalid API key` to every router account. The router dropped the old key at the first write, and runs already
// under way kept sending it. This test drives a real rotation against a fake CLIProxyAPI (its client-key list, its
// management routes, its `/v1/models` check) and, after every step that changes the router or Arc, sends the key each
// kind of reader would send through the one choke point every router call leaves by (`resolveOutboundTransport`):
// - a run under way since before the rotation, which resolved its key once and holds the old one;
// - a run that starts now, which resolves its key from the Vault.
// Every one of those must be a key the router holds at that moment: no 401, at any step.

vi.mock("../confirm/record.js", () => ({ recordConfirmedCall: async () => {} }));

const { executeConnectRouter } = await import("./providers-connect-router.js");
type ConnectRouterDeps = NonNullable<Parameters<typeof executeConnectRouter>[2]>;
const clientKeys = await import("../../gateway/router-panel/client-key.js");
const { resolveOutboundTransport } = await import("../providers/outbound-transport.js");
const { clearVirtualAccountAdaptersForTests, registerVirtualAccountAdapter } =
  await import("../providers/virtual-account-adapter.js");
const rotation = await import("../providers/router-key-rotation.js");
const { findBoundCredentialViolation, resetBoundCredentialsForTests } =
  await import("../../infra/net/bound-credential-guard.js");

const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };
const CALL = {
  action: "connect_router",
  baseUrl: "https://router.example.test",
  managementKey: { source: "vault", provider: "player-one", id: "mgmt-1" },
  rotate: true,
};
const ROOT = "https://router.example.test";
const ENDPOINT = `${ROOT}/v1`;
const MINTED_REF = { source: "vault" as const, provider: "player-one" as const, id: "minted-1" };
const FAKE_MGMT = "fake-management-key-for-the-test"; // secret-scan-ok: test fake
const OLD_KEY = "fake-old-client-key-before-rotation"; // secret-scan-ok: test fake
const NEW_KEY = "fake-new-client-key-after-rotation"; // secret-scan-ok: test fake
const OTHER_APP_KEY = "another-apps-client-key-on-router"; // secret-scan-ok: test fake
const ACCOUNT = "anthropic:via:cliproxy:a5";

const ROW: ProviderRecord = {
  id: "cliproxy",
  type: "cliproxy",
  baseUrl: ENDPOINT,
  enabled: true,
  discovery: true,
  position: 0,
  meta: { routerPanel: { managementKeyVaultItemId: "mgmt-1" } },
};

/** A CLIProxyAPI with the client-key routes `client-key.ts` uses, holding its keys in a list. */
function fakeRouter(initial: string[]) {
  const keys = [...initial];
  const writes: string[] = [];
  let onWrite: (what: string) => void = () => {};
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const bearer = headers.Authorization?.replace(/^Bearer /u, "");
    const method = init?.method ?? "GET";
    if (url.pathname === "/v1/models") {
      return new Response("{}", { status: bearer && keys.includes(bearer) ? 200 : 401 });
    }
    if (url.pathname !== "/v0/management/api-keys" || bearer !== FAKE_MGMT) {
      return new Response("{}", { status: 401 });
    }
    if (method === "GET") {
      return new Response(JSON.stringify({ "api-keys": [...keys] }), { status: 200 });
    }
    if (method === "PATCH") {
      // CLIProxyAPI's patchStringList: replace the first entry equal to `old`, or append `new`.
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { old: string; new: string };
      const at = keys.indexOf(body.old);
      if (at >= 0) {
        keys[at] = body.new;
      } else {
        keys.push(body.new);
      }
      writes.push(body.old === body.new ? "add" : "replace");
      onWrite(writes.at(-1) ?? "");
      return new Response("{}", { status: 200 });
    }
    if (method === "DELETE") {
      const index = Number(url.searchParams.get("index"));
      keys.splice(index, 1);
      writes.push("delete");
      onWrite("delete");
      return new Response("{}", { status: 200 });
    }
    return new Response("{}", { status: 405 });
  }) as typeof fetch;
  return {
    keys,
    writes,
    fetchFn,
    setOnWrite: (fn: (what: string) => void) => {
      onWrite = fn;
    },
  };
}

function storeFor(key: string): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key },
      [ACCOUNT]: {
        type: "api_key",
        provider: "anthropic",
        key,
        accountKind: "subscription",
        servedModels: ["claude-opus-5-5"],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a5",
          ref: "r5",
          label: "CLIProxyAPI",
        },
      } as AuthProfileStore["profiles"][string],
    },
  };
}

function rotationHarness(
  over: { verifyOk?: boolean; initialKeys?: string[]; newKeys?: string[]; bindingCheckOnly?: boolean } = {},
) {
  const newKeys = [...(over.newKeys ?? [])];
  const router = fakeRouter(over.initialKeys ?? [OTHER_APP_KEY, OLD_KEY]);
  let vaultValue = OLD_KEY;
  // A run under way since before the rotation holds its resolved key and its own copy of the store.
  const inFlightStore = storeFor(OLD_KEY);
  const refused: string[] = [];
  const probe = (step: string) => {
    // The binding check below must see the new key as the rotation left it: a probe resolving a new run first would
    // bind it itself, through the connection, and hide a missing binding.
    if (over.bindingCheckOnly) {
      return;
    }
    const readers: Array<[string, AuthProfileStore, string]> = [
      ["run under way", inFlightStore, OLD_KEY],
      ["new run", storeFor(vaultValue), vaultValue],
    ];
    for (const [who, store, held] of readers) {
      const resolved = resolveOutboundTransport(store, ACCOUNT, "anthropic/claude-opus-5-5", "chat", {
        clientToken: held,
        baseUrl: ENDPOINT,
      });
      if (!resolved.ok || resolved.mode !== "virtual") {
        refused.push(`${step}: ${who} not resolved`);
        continue;
      }
      if (!router.keys.includes(resolved.token)) {
        refused.push(`${step}: ${who} would get 401`);
      }
    }
  };
  router.setOnWrite((what) => probe(`after router ${what}`));
  const withFetch = <P extends object>(params: P) => ({ ...params, fetchFn: router.fetchFn });
  const deps = {
    getProvider: (id: string) => (id === ROW.id ? ROW : undefined),
    projectOf: () => "project-a",
    validate: async (itemId: string): Promise<RouterVaultValidationResult> => ({
      ok: true,
      item: { id: itemId, name: "router management key" },
      facts: { kind: "api-key", sourceType: "agent-import", version: 1, materialFingerprint: "fp-1" },
    }),
    readManagementKey: async () => ({ ok: true as const, secret: FAKE_MGMT }),
    makeKey: () => newKeys.shift() ?? NEW_KEY,
    mintedKeyExists: async () => true,
    readMintedKey: (async () => ({
      ok: true as const,
      sourceId: "router-minted:cliproxy:default",
      ref: MINTED_REF,
      item: {} as never,
      boundEndpoint: ENDPOINT,
      value: vaultValue,
    })) as never,
    replaceStoredKey: (async (input: { value: string }) => {
      vaultValue = input.value;
      probe("after Vault update");
      return { sourceId: "router-minted:cliproxy:default", ref: MINTED_REF, item: {} as never };
    }) as never,
    // Every router write goes through the real client-key code, against the fake router. `replaceKey` is the
    // pre-fix in-place write, kept so the same test shows the 401 window on main.
    addKey: (params: Parameters<typeof clientKeys.addRouterClientKey>[0]) =>
      clientKeys.addRouterClientKey(withFetch(params)),
    replaceKey: (params: Record<string, unknown>) =>
      (clientKeys as unknown as Record<string, (p: unknown) => Promise<unknown>>).replaceRouterClientKey(
        withFetch(params),
      ),
    addRotatedKey: (params: Record<string, unknown>) =>
      (clientKeys as unknown as Record<string, (p: unknown) => Promise<unknown>>).addRotatedRouterClientKey(
        withFetch(params),
      ),
    removeKey: (params: Parameters<typeof clientKeys.removeRouterClientKey>[0]) =>
      clientKeys.removeRouterClientKey(withFetch(params)),
    verifyKey: (params: Parameters<typeof clientKeys.verifyRouterClientKey>[0]) =>
      clientKeys.verifyRouterClientKey({ ...withFetch(params), retryDelaysMs: [], sleep: async () => {} }),
    flushCaches: async () => {
      // Review P2: once a run under way is handed the new key, that key is already held to the router alone, so a path
      // that sends a router key elsewhere is refused with it as it was with the old one.
      const handed = rotation.swapRetiredRouterKey({ apiKey: OLD_KEY }).apiKey ?? "";
      if (handed !== OLD_KEY) {
        const headers = { Authorization: `Bearer ${handed}` };
        if (!findBoundCredentialViolation("https://api.anthropic.com/v1/messages", headers)) {
          refused.push("after cache flush: the new key could leave for another host");
        }
        if (findBoundCredentialViolation(`${ENDPOINT}/messages`, headers)) {
          refused.push("after cache flush: the new key was refused at its own router");
        }
      }
      probe("after cache flush");
    },
    verifyLive: async () => {
      probe("during live check");
      if (over.verifyOk === false) {
        return { ok: false as const, message: "the live check failed" };
      }
      return router.keys.includes(vaultValue)
        ? { ok: true as const }
        : { ok: false as const, message: "the router refused the key the turn path resolved" };
    },
    link: () => {},
    refreshDiscovery: () => {},
    readUsedFor: async () => undefined,
  } as unknown as ConnectRouterDeps;
  return { deps, router, refused, probe, vault: () => vaultValue };
}

describe("router key rotation without a 401 window (T-1206)", () => {
  beforeEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
    rotation.resetRouterKeyRotationsForTests();
    resetBoundCredentialsForTests();
  });
  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    rotation.resetRouterKeyRotationsForTests();
    resetBoundCredentialsForTests();
  });

  it("never sends a key the router no longer holds, from a run under way or a new one, at any step", async () => {
    const h = rotationHarness();
    const answer = (await executeConnectRouter(CALL, CTX, h.deps)) as Record<string, unknown>;
    h.probe("after rotation");

    expect(answer).toMatchObject({ status: "ok", rotated: true });
    expect(h.refused).toEqual([]);
    // The router ends with the new key in place of the old one, another app's key untouched.
    expect(h.router.keys).toEqual([OTHER_APP_KEY, NEW_KEY]);
    expect(h.router.writes).toEqual(["add", "delete"]);
    expect(h.vault()).toBe(NEW_KEY);
    expect(JSON.stringify(answer)).not.toContain(OLD_KEY);
    expect(JSON.stringify(answer)).not.toContain(NEW_KEY);
    expect(JSON.stringify(answer)).not.toContain(FAKE_MGMT);
  });

  it("rolls back with no 401 either: the old key never leaves the router, and the new key goes", async () => {
    const h = rotationHarness({ verifyOk: false });
    const answer = (await executeConnectRouter(CALL, CTX, h.deps)) as Record<string, unknown>;
    h.probe("after rollback");

    expect(answer).toMatchObject({ status: "error", error: "client_key_not_live" });
    expect(h.refused).toEqual([]);
    expect(h.router.keys).toEqual([OTHER_APP_KEY, OLD_KEY]);
    expect(h.vault()).toBe(OLD_KEY);
  });

  // Review of #1036: two rotations at once each added a key, and the one recorded first stayed live on the router with
  // nothing in Arc knowing it. One rotation per connection runs; the other is refused before it writes anything.
  it("runs one rotation per connection at a time: two at once leave exactly one new key and no orphan", async () => {
    const SECOND_KEY = "fake-second-client-key-never-added"; // secret-scan-ok: test fake
    const h = rotationHarness({ newKeys: [NEW_KEY, SECOND_KEY] });
    const answers = (await Promise.all([
      executeConnectRouter(CALL, CTX, h.deps),
      executeConnectRouter(CALL, CTX, h.deps),
    ])) as Array<Record<string, unknown>>;

    const statuses = answers.map((answer) => String(answer.status));
    expect(statuses.toSorted((a, b) => a.localeCompare(b))).toEqual(["error", "ok"]);
    const refusedAnswer = answers.find((answer) => answer.status === "error");
    expect(refusedAnswer).toMatchObject({ error: "rotation_in_progress" });
    expect(String(refusedAnswer?.message)).toContain("a rotation is already in progress");
    expect(h.router.keys).toEqual([OTHER_APP_KEY, NEW_KEY]);
    expect(h.router.keys).not.toContain(SECOND_KEY);
    expect(h.router.writes).toEqual(["add", "delete"]);
    expect(h.vault()).toBe(NEW_KEY);
    expect(h.refused).toEqual([]);

    // The claim is released: the next rotation runs, and still leaves one key of Arc's on the router.
    const next = (await executeConnectRouter(CALL, CTX, h.deps)) as Record<string, unknown>;
    expect(next).toMatchObject({ status: "ok", rotated: true });
    expect(h.router.keys).toEqual([OTHER_APP_KEY, SECOND_KEY]);
  });

  // The orphan main left when the old key was already gone (PATCH {old, new} appends): add-then-remove leaves only the
  // new key, never a second one.
  it("leaves exactly the new key when the old one was already gone from the router", async () => {
    const h = rotationHarness({ initialKeys: [OTHER_APP_KEY] });
    const answer = (await executeConnectRouter(CALL, CTX, h.deps)) as Record<string, unknown>;

    expect(answer).toMatchObject({ status: "ok", rotated: true });
    expect(String(answer.note)).toContain("the previous key was already gone from the router");
    expect(h.router.keys).toEqual([OTHER_APP_KEY, NEW_KEY]);
    expect(h.router.writes).toEqual(["add"]);
    expect(h.vault()).toBe(NEW_KEY);
  });

  it("holds the new key to the router before a run under way is handed it, before anything else could bind it", async () => {
    const h = rotationHarness({ bindingCheckOnly: true });
    const answer = (await executeConnectRouter(CALL, CTX, h.deps)) as Record<string, unknown>;

    expect(answer).toMatchObject({ status: "ok", rotated: true });
    expect(h.refused).toEqual([]);
  });

  it("never puts back an old key the operator had already removed", async () => {
    const h = rotationHarness({ initialKeys: [OTHER_APP_KEY], verifyOk: false });
    const answer = (await executeConnectRouter(CALL, CTX, h.deps)) as Record<string, unknown>;

    expect(answer).toMatchObject({ status: "error", error: "client_key_not_live" });
    expect(String(answer.message)).toContain("old key was already gone from the router");
    expect(h.router.keys).toEqual([OTHER_APP_KEY, NEW_KEY]);
    expect(h.vault()).toBe(NEW_KEY);
  });
});
