/**
 * A sandboxed caller of `providers` sees stand-ins for non-generic account ids, and its stand-ins reach the real
 * account. A trusted caller's answers are unchanged.
 * The loopback gateway, the auth store, the device identity and the usage reader are replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const UUID_ID = "anthropic:5eed0001-7e57-4a11-8b0b-c0ffee000001";
const EMAIL_ID = "openai-codex:alex-example.com";
const MACHINE_ID = "google-antigravity:studio-pc";
const IDS = ["anthropic:default", UUID_ID, EMAIL_ID, "anthropic:via:cliproxy:a1", "xai:api-key", MACHINE_ID];

const mocks = vi.hoisted(() => ({
  requests: [] as Array<{ method: string; params: Record<string, unknown> }>,
  storeReads: 0,
  discovered: [] as string[],
  recorded: [] as unknown[],
}));

vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  loadAuthProfileStore: () => {
    mocks.storeReads += 1;
    return {
      version: 1,
      profiles: Object.fromEntries(IDS.map((id) => [id, { type: "oauth", provider: id.split(":")[0] }])),
      order: { anthropic: ["anthropic:default", UUID_ID, "anthropic:via:cliproxy:a1"] },
    };
  },
}));

vi.mock("../../infra/canonical-gateway-device.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/canonical-gateway-device.js")>()),
  resolveCanonicalGatewayDeviceIdentity: () => ({
    deviceId: "device-1",
    publicKeyPem: "public",
    privateKeyPem: "fake-device-private-key",
  }),
}));

vi.mock("./providers-retarget.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./providers-retarget.js")>()),
  executeRetarget: async (params: Record<string, unknown>) => {
    mocks.requests.push({ method: "retarget", params });
    return { status: "ok", from: params.provider, to: params.to };
  },
}));

// What a confirmed call writes into the chat (a system entry no answer rewrites), kept to check.
vi.mock("../confirm/record.js", () => ({
  recordConfirmedCall: vi.fn(async (call: unknown) => {
    mocks.recorded.push(call);
  }),
}));

// The switch's writer: what the confirm records is the subject here, not the store write.
vi.mock("../auth-profiles/agent-use.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/agent-use.js")>()),
  setAccountAgentUse: async (params: { allowed: boolean; by: string }) => ({
    ok: true,
    setting: { allowed: params.allowed, by: params.by, at: "2026-12-01T10:00:00.000Z" },
  }),
}));

vi.mock("./account-usage-load.js", () => ({
  readAccountUsage: () => (account: { id?: unknown }) => ({
    reported: false,
    reason: `no meter for ${String(account.id)}`,
  }),
}));

function row(id: string, extra: Record<string, unknown> = {}) {
  return { id, provider: id.split(":")[0], source: "profile", type: "oauth", ...extra };
}

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string, params: Record<string, unknown>) => {
        mocks.requests.push({ method, params });
        switch (method) {
          case "providers.list":
            return { providers: [{ id: "anthropic", enabled: true }] };
          case "onboard.status":
            return {
              providers: [
                row("anthropic:default"),
                row(UUID_ID, { email: "alex@example.com" }), // pii-ok: fake address
                row(EMAIL_ID, { email: "alex@example.com" }), // pii-ok: fake address
                row("anthropic:via:cliproxy:a1", { type: "api_key" }),
                row("xai:api-key", { type: "api_key" }),
                row(MACHINE_ID, {
                  type: "machine",
                  customName: "Pat's sign-in",
                  machineSignIn: {
                    nodeId: "studio-pc",
                    computerName: "Pats-MacBook",
                    customName: "Pat's sign-in",
                    status: "signed-in",
                  },
                }),
              ],
            };
          case "pools.list":
            return {
              pools: [
                {
                  id: "default",
                  name: "Default Pool",
                  accountOrder: ["anthropic:default", UUID_ID, "anthropic:via:cliproxy:a1", EMAIL_ID],
                  revision: "r1",
                },
              ],
            };
          case "providers.health":
            return {
              issues: [
                {
                  profileId: UUID_ID,
                  label: "Pat Work",
                  accountSubject: "Pat Work (Claude)",
                  message: `Account ${UUID_ID} is cooling.`,
                },
              ],
            };
          case "providers.discover":
            return { result: { reachable: true, models: mocks.discovered } };
          case "routing.get":
            return { unavailable: [] };
          case "providers.usedFor":
            return { ok: true, profileId: params.profileId, stepOpen: false, rows: [] };
          case "providers.setAccountPlace":
            return { ok: true, clearedAllowed: [] };
          case "cooldowns.clear":
            return { ok: true, cleared: [params.profileId] };
          case "cooldowns.list":
            return {
              cooldowns: [
                // An old id with no name: the gateway labels it by its id's tail, the email slug.
                {
                  profileId: EMAIL_ID,
                  provider: "openai-codex",
                  label: "alex-example.com",
                  until: 2,
                  scope: "account",
                },
                { profileId: UUID_ID, provider: "anthropic", label: "Pat Work", until: 3, scope: "account" },
                { profileId: "anthropic:default", provider: "anthropic", label: "default", until: 4, scope: "account" },
              ],
            };
          case "providers.delete":
            if (Array.isArray(params.confirmConfigEntries)) {
              return { ok: true, removedConfigEntries: params.confirmConfigEntries };
            }
            throw Object.assign(new Error("1p.json still names the connection."), {
              gatewayCode: "config_entries_remove_confirm",
              details: { configEntries: [`auth.profiles.${UUID_ID}`, "models.providers.anthropic"] },
            });
          default:
            return { ok: true };
        }
      },
    }),
}));

const { createProvidersTool } = await import("./providers.js");
const { buildSandboxedProfileIds } = await import("./sandboxed-profile-ids.js");

async function call(sandboxed: boolean | undefined, params: Record<string, unknown>) {
  const ctx = sandboxed === undefined ? { agentId: "main" } : { agentId: "main", sandboxed };
  return (await createProvidersTool(ctx).execute("call", params)) as Record<string, unknown>;
}

const writes = () =>
  mocks.requests.filter((request) => !["providers.usedFor", "onboard.status", "pools.list"].includes(request.method));

/** The stand-ins a sandboxed list shows, read from the list itself. */
async function standIns(): Promise<Record<string, string>> {
  const listed = (await call(true, { action: "list" })) as { accounts: Array<{ id: string }> };
  const ids = listed.accounts.map((account) => account.id);
  return { uuid: ids[1], email: ids[2], machine: ids[5] };
}

describe("providers: stand-in account ids for a sandboxed caller", () => {
  beforeEach(() => {
    mocks.requests.length = 0;
    mocks.storeReads = 0;
  });

  it("lists no uuid, email or email slug, and keeps ids that name nobody", async () => {
    const text = JSON.stringify(await call(true, { action: "list" }));
    for (const secret of [
      "alex",
      "example.com",
      "5eed0001",
      "studio-pc",
      "Pats-MacBook",
      "Pat's sign-in",
      "Pat Work",
    ]) {
      expect(text).not.toContain(secret);
    }
    const listed = JSON.parse(text) as {
      accounts: Array<{ id: string; usage: { reason: string } }>;
      pools: Array<{ order: string[] }>;
      issues: Array<{ profileId: string; message: string }>;
    };
    const ids = listed.accounts.map((account) => account.id);
    expect(ids[0]).toBe("anthropic:default");
    expect(ids[1]).toMatch(/^anthropic:acct-[0-9a-f]{10}$/u);
    expect(ids[2]).toMatch(/^openai-codex:acct-[0-9a-f]{10}$/u);
    expect(ids.slice(3, 5)).toEqual(["anthropic:via:cliproxy:a1", "xai:api-key"]);
    expect(ids[5]).toMatch(/^google-antigravity:acct-[0-9a-f]{10}$/u);
    expect(listed.pools.map((pool) => pool.order)).toEqual([
      ["anthropic:default", ids[1], "anthropic:via:cliproxy:a1", ids[2]],
    ]);
    expect(listed.issues).toEqual([{ profileId: ids[1], message: `Account ${ids[1]} is cooling.` }]);
    expect(JSON.stringify(listed.accounts[5])).toContain("signed in on its computer");
    expect(listed.accounts[2]?.usage.reason).toBe(`no meter for ${ids[2]}`);
    // The stand-in is keyed from the gateway's device key, not from the id alone.
    const fromKey = buildSandboxedProfileIds(
      [{ current: IDS, mentioned: IDS }],
      (await import("node:crypto"))
        .createHmac("sha256", "fake-device-private-key")
        .update("player-one:sandboxed-profile-id:v1")
        .digest(),
    );
    expect(fromKey.standInOf(EMAIL_ID)).toBe(ids[2]);
  });

  it("reaches the real account with a stand-in: set_place, clear_cooldown and used_for, and reads it in set_order", async () => {
    const { uuid, email, machine } = await standIns();
    mocks.requests.length = 0;

    const placed = await call(true, { action: "set_place", profileId: email, place: "not_routable" });
    expect(placed).toMatchObject({ status: "ok", profileId: email });
    const cleared = await call(true, { action: "clear_cooldown", profileId: uuid });
    expect(cleared).toMatchObject({ status: "ok", profileId: uuid });
    const usedFor = await call(true, { action: "used_for", profileId: machine });
    expect(usedFor.status).toBe("ok");
    expect(JSON.stringify(usedFor)).not.toContain(MACHINE_ID);
    const ordered = await call(true, {
      action: "set_order",
      provider: "anthropic",
      order: [uuid, "anthropic:default"],
    });
    expect(ordered).toMatchObject({
      status: "error",
      error: "use_update_pool",
      pools: [{ poolId: "default", order: ["anthropic:default", uuid, "anthropic:via:cliproxy:a1"] }],
    });

    expect(writes()).toEqual([
      { method: "providers.setAccountPlace", params: { profileId: EMAIL_ID, kind: "chat", place: "not_routable" } },
      { method: "cooldowns.clear", params: { profileId: UUID_ID } },
    ]);
    expect(mocks.requests.filter((request) => request.method === "providers.usedFor")).toContainEqual({
      method: "providers.usedFor",
      params: { profileId: MACHINE_ID },
    });
  });

  it("refuses an unknown stand-in or raw profile id as an unknown account", async () => {
    for (const given of ["openai-codex:acct-0123456789", EMAIL_ID, UUID_ID]) {
      mocks.requests.length = 0;
      expect(await call(true, { action: "set_place", profileId: given, place: "not_routable" })).toEqual({
        status: "error",
        error: "not_found",
        message: `No account "${given}". Use action=list to see the account ids.`,
      });
      expect(await call(true, { action: "set_order", provider: "anthropic", order: [given] })).toMatchObject({
        status: "error",
        error: "not_found",
      });
      expect(await call(true, { action: "clear_cooldown", provider: given })).toMatchObject({ error: "not_found" });
      expect(mocks.requests).toEqual([]);
    }
    // An id that names nobody passes as it is.
    expect(
      await call(true, { action: "set_place", profileId: "anthropic:default", place: "not_routable" }),
    ).toMatchObject({ status: "ok", profileId: "anthropic:default" });
  });

  it("gives a trusted caller the same answer as before, real ids and all, without reading the store", async () => {
    const plain = await call(undefined, { action: "list" });
    const unsandboxed = await call(false, { action: "list" });
    expect(JSON.stringify(unsandboxed)).toBe(JSON.stringify(plain));
    const text = JSON.stringify(unsandboxed);
    for (const id of IDS) {
      expect(text).toContain(id);
    }
    expect(text).toContain("alex@example.com"); // pii-ok: fake address
    expect(await call(false, { action: "set_place", profileId: EMAIL_ID, place: "not_routable" })).toMatchObject({
      status: "ok",
      profileId: EMAIL_ID,
    });
    expect(mocks.storeReads).toBe(0);
  });

  it("answers a guessed id echoed back the same way whether or not the account exists", async () => {
    const discover = async (models: string[]) => {
      mocks.discovered = models;
      return JSON.stringify(
        await call(true, { action: "discover", name: "mine", baseUrl: "https://models.example.test" }),
      );
    };
    const known = await discover([EMAIL_ID]);
    const unknown = await discover(["openai-codex:bob-example.com"]);
    for (const text of [known, unknown]) {
      expect(text).not.toContain("example.com");
      expect(text).toMatch(/"models":\["openai-codex:acct-[0-9a-f]{10}"\]/u);
    }
    expect(known.length).toBe(unknown.length);
    const shape = (text: string) => text.replace(/acct-[0-9a-f]{10}/gu, "acct-?");
    expect(shape(known)).toBe(shape(unknown));
  });

  it("refuses a sandboxed connect under an email-like label before asking anything", async () => {
    const connect = async (label: string) =>
      await call(true, {
        action: "connect",
        provider: "openai-codex",
        label,
        credentialRef: { source: "vault", provider: "player-one", id: "item-1" },
      });
    // An opaque OAuth id (`acct-<8 hex>`), a router name and `api-key` name nobody but are refused too: the same label
    // replaces that account's key.
    for (const label of [
      "alex-example.com",
      "Alex Example",
      "5eed0001-7e57-4a11-8b0b-c0ffee000001",
      "acct-1234abcd",
      "a1",
      "api-key",
    ]) {
      mocks.requests.length = 0;
      expect(await connect(label)).toEqual({
        status: "error",
        error: "invalid_params",
        message: "A sandboxed session connects under label 'default' or 'account-<n>' only (or leaves label out).",
      });
      expect(mocks.requests).toEqual([]);
    }
    for (const label of ["default", "Account 2"]) {
      mocks.requests.length = 0;
      expect((await connect(label)).error).not.toBe("invalid_params");
      expect(mocks.requests.map((request) => request.method)).toContain("providers.available");
    }
  });

  it.each([
    ["agent_use", {}],
    ["account_use", { use: "agents" }],
  ] as const)(
    "%s off from a sandboxed caller: the confirm's record in the chat names the stand-in",
    async (action, extra) => {
      const { email } = await standIns();
      mocks.recorded.length = 0;
      const off = { action, profileId: email, allowed: false, ...extra };
      const first = await call(true, off);
      const token = /confirm: "([^"]+)"/.exec(String(first.message))?.[1];
      expect(token).toBeDefined();
      expect(await call(true, { ...off, confirm: token, reason: "Not for agents." })).toMatchObject({ status: "ok" });
      expect(mocks.recorded).toHaveLength(1);
      // The operator's own summary alone names the account; everything the agent reads names the stand-in.
      const { operatorSummary, ...agentRead } = mocks.recorded[0] as Record<string, unknown>;
      expect(JSON.stringify(agentRead)).not.toContain("alex");
      expect(operatorSummary).toContain(EMAIL_ID);
      expect(mocks.recorded[0]).toMatchObject({ data: { profileId: email } });
    },
  );

  it("refuses sign_in to a sandboxed caller and starts nothing", async () => {
    const answer = await call(true, { action: "sign_in", provider: "github-copilot" });
    expect(answer).toMatchObject({ status: "error", error: "sandboxed" });
    expect(mocks.requests.some((request) => request.method === "onboard.oauth.start")).toBe(false);
  });

  it("refuses anything but a string where an account id goes", async () => {
    for (const params of [
      { action: "set_place", profileId: ["anthropic:default"], place: "not_routable" },
      { action: "set_order", provider: "anthropic", order: [["anthropic:default"]] },
      { action: "set_order", provider: "anthropic", order: [{ id: "anthropic:default" }] },
    ]) {
      mocks.requests.length = 0;
      expect(await call(true, params)).toMatchObject({ status: "error", error: "not_found" });
      expect(mocks.requests).toEqual([]);
    }
  });

  it("maps a retarget `to` stand-in and refuses a real id there", async () => {
    const { email } = await standIns();
    mocks.requests.length = 0;
    expect(await call(true, { action: "retarget", provider: "openai", to: email, dryRun: true })).toEqual({
      status: "ok",
      from: "openai",
      to: email,
    });
    expect(mocks.requests).toEqual([
      { method: "retarget", params: { action: "retarget", provider: "openai", to: EMAIL_ID, dryRun: true } },
    ]);
    mocks.requests.length = 0;
    expect(await call(true, { action: "retarget", provider: "openai", to: EMAIL_ID })).toMatchObject({
      status: "error",
      error: "not_found",
    });
    expect(mocks.requests).toEqual([]);
  });
});

describe("providers: a sandboxed caller's cooldowns and disconnect name no account", () => {
  beforeEach(() => {
    mocks.requests.length = 0;
    mocks.recorded.length = 0;
  });

  it("labels each cooldown by its stand-in, never by the account's name or an id tail that names the person", async () => {
    const ids = await standIns();
    const answer = await call(true, { action: "cooldowns" });
    const text = JSON.stringify(answer);
    for (const secret of ["alex", "example.com", "5eed0001", "Pat Work"]) {
      expect(text).not.toContain(secret);
    }
    const rows = (answer as { cooldowns: Array<{ profileId: string; label: string }> }).cooldowns;
    expect(rows.map((row) => [row.profileId, row.label])).toEqual([
      [ids.email, ids.email],
      [ids.uuid, ids.uuid],
      ["anthropic:default", "anthropic:default"],
    ]);

    // The owner's view is as before.
    const trusted = (await call(false, { action: "cooldowns" })) as { cooldowns: Array<{ label: string }> };
    expect(trusted.cooldowns.map((row) => row.label)).toEqual(["alex-example.com", "Pat Work", "default"]);
  });

  it("shows a disconnect's auth.profiles entry by its stand-in, and its confirm still removes the real entry", async () => {
    const ids = await standIns();
    const ctx = { agentId: "main", sandboxed: true, sessionKey: "agent:main:main", runId: "run-1" };
    const tool = createProvidersTool(ctx);
    const asked = (await tool.execute("call", { action: "disconnect", provider: "anthropic" })) as Record<
      string,
      unknown
    >;
    expect(asked.error).toBe("confirm_required");
    const askedText = JSON.stringify(asked);
    expect(askedText).not.toContain("5eed0001");
    expect(askedText).toContain(`auth.profiles.${ids.uuid}`);
    expect(askedText).toContain("models.providers.anthropic");

    const token = /confirm: "(confirm-[^"]+)"/u.exec(String(asked.message))?.[1];
    expect(token).toBeDefined();
    const done = (await tool.execute("call", {
      action: "disconnect",
      provider: "anthropic",
      confirm: token,
      reason: "the owner asked",
    })) as Record<string, unknown>;
    expect(done.status).toBe("ok");
    expect(JSON.stringify(done)).not.toContain("5eed0001");
    expect(JSON.stringify(done)).toContain(`auth.profiles.${ids.uuid}`);
    // The chat's record of the confirm names the entries by count, never by id.
    expect(mocks.recorded).toHaveLength(1);
    const recorded = JSON.stringify(mocks.recorded);
    expect(recorded).not.toContain("5eed0001");
    expect(recorded).not.toContain(ids.uuid);
    expect(recorded).toContain("remove 2 entries from 1p.json");
    expect(mocks.requests.filter((request) => request.method === "providers.delete").at(-1)?.params).toEqual({
      id: "anthropic",
      confirmConfigEntries: ["models.providers.anthropic", `auth.profiles.${UUID_ID}`],
    });
  });
});
