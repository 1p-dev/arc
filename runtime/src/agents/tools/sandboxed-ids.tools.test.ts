/**
 * Stand-in account ids for sandboxed callers of `models`, `routing` (its pool actions) and `harness_pools`: a
 * sandboxed answer carries no uuid or email-slug id, an id-taking action reaches the real account with a stand-in,
 * and a trusted caller's answer is unchanged. Each tool's own work below the id handling is replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const UUID_ID = "anthropic:5eed0001-7e57-4a11-8b0b-c0ffee000001";
const EMAIL_ID = "openai-codex:alex-example.com";
const MACHINE_ID = "google-antigravity:studio-pc";
/** The operator's own name for an account. */
const NAME = "Pat Work";
const IDS = ["anthropic:default", UUID_ID, EMAIL_ID, MACHINE_ID];

const mocks = vi.hoisted(() => ({
  requests: [] as Array<{ method: string; params: Record<string, unknown> }>,
  poolCalls: [] as Array<{ action: string; params: Record<string, unknown>; deps?: Record<string, unknown> }>,
}));

vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  loadAuthProfileStore: () => ({
    version: 1,
    profiles: Object.fromEntries(IDS.map((id) => [id, { type: "oauth", provider: id.split(":")[0] }])),
  }),
}));

vi.mock("../../infra/canonical-gateway-device.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/canonical-gateway-device.js")>()),
  resolveCanonicalGatewayDeviceIdentity: () => ({
    deviceId: "device-1",
    publicKeyPem: "public",
    privateKeyPem: "fake-device-private-key",
  }),
}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string, params: Record<string, unknown>) => {
        mocks.requests.push({ method, params });
        if (method === "harnesses.pool.get") {
          return {
            harness: "claude",
            pools: [{ provider: "anthropic" }],
            list: [
              { profileId: "anthropic:default", provider: "anthropic", phrase: "in_your_plan", canBill: false },
              { profileId: UUID_ID, provider: "anthropic", label: NAME, phrase: "in_your_plan", canBill: false },
            ],
            addable: [
              { profileId: EMAIL_ID, provider: "openai-codex", label: NAME, phrase: "in_your_plan", canBill: false },
            ],
          };
        }
        return { changed: true, list: [{ profileId: "anthropic:default", provider: "anthropic" }] };
      },
    }),
}));

vi.mock("./models-voice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./models-voice.js")>()),
  executeVoiceRoute: async () => ({
    status: "ok",
    transcription: { account: UUID_ID, note: `Transcribed with ${EMAIL_ID}.` },
    // A pinned chain entry names its account after "@".
    chain: [`anthropic/claude-opus-5@${UUID_ID}`, `openai-codex/gpt-5@${EMAIL_ID}`],
  }),
}));

vi.mock("./routing-pools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./routing-pools.js")>()),
  runRoutingPoolAction: async (action: string, params: Record<string, unknown>, deps?: Record<string, unknown>) => {
    mocks.poolCalls.push({ action, params, deps });
    return {
      status: "ok",
      pool: {
        id: "default",
        harnessSignInRefs: params.harnessSignInRefs ?? [MACHINE_ID],
        ...(params.accountOrder !== undefined ? { accountOrder: params.accountOrder } : {}),
      },
    };
  },
}));

const { createModelsTool } = await import("./models.js");
const { createRoutingTool } = await import("./routing.js");
const { createHarnessPoolsTool } = await import("./harness-pools.js");

const SECRETS = ["5eed0001", "alex", "example.com", MACHINE_ID, NAME];

function expectNoSecrets(value: unknown) {
  const text = JSON.stringify(value);
  for (const secret of SECRETS) {
    expect(text).not.toContain(secret);
  }
}

/** The one `<provider>:acct-<10 hex>` stand-in of `provider` in an answer. */
function standInOf(value: unknown, provider: string): string {
  const match = new RegExp(`${provider}:acct-[0-9a-f]{10}`, "u").exec(JSON.stringify(value));
  expect(match).not.toBeNull();
  return match?.[0] ?? "";
}

beforeEach(() => {
  mocks.requests.length = 0;
  mocks.poolCalls.length = 0;
});

describe("models for a sandboxed caller", () => {
  it("answers with stand-ins, and a trusted caller with the real ids", async () => {
    const call = (sandboxed?: boolean) =>
      createModelsTool({ sessionKey: "agent:main:main", ...(sandboxed === undefined ? {} : { sandboxed }) }).execute(
        "call",
        { action: "voice" },
      );
    const sandboxed = await call(true);
    expectNoSecrets(sandboxed);
    expect(standInOf(sandboxed, "anthropic")).toMatch(/^anthropic:acct-/u);
    const plain = await call();
    expect(plain).toEqual({
      status: "ok",
      transcription: { account: UUID_ID, note: `Transcribed with ${EMAIL_ID}.` },
      chain: [`anthropic/claude-opus-5@${UUID_ID}`, `openai-codex/gpt-5@${EMAIL_ID}`],
    });
    expect(await call(false)).toEqual(plain);
  });
});

describe("routing pools for a sandboxed caller", () => {
  const call = (params: Record<string, unknown>, sandboxed?: boolean) =>
    createRoutingTool({ sessionKey: "agent:main:main", ...(sandboxed === undefined ? {} : { sandboxed }) }).execute(
      "call",
      params,
    );

  it("tells the pool action its caller is sandboxed, and a trusted caller's not", async () => {
    await call({ action: "pools" }, true);
    expect(mocks.poolCalls.at(-1)?.deps?.sandboxed).toBe(true);
    await call({ action: "pools" });
    expect(mocks.poolCalls.at(-1)?.deps?.sandboxed).toBeUndefined();
  });

  it("lists stand-ins and sets a pool's sign-in refs with one", async () => {
    const listed = await call({ action: "pools" }, true);
    expectNoSecrets(listed);
    const standIn = standInOf(listed, "google-antigravity");

    const set = await call(
      { action: "set_pool_harness_sign_ins", poolId: "default", harnessSignInRefs: [standIn] },
      true,
    );
    expect(mocks.poolCalls.at(-1)?.params.harnessSignInRefs).toEqual([MACHINE_ID]);
    expectNoSecrets(set);

    mocks.poolCalls.length = 0;
    expect(
      await call({ action: "set_pool_harness_sign_ins", poolId: "default", harnessSignInRefs: [MACHINE_ID] }, true),
    ).toMatchObject({ status: "error", error: "not_found" });
    expect(mocks.poolCalls).toEqual([]);
  });

  it("maps accountOrder stand-ins for create_pool and update_pool and refuses unmapped ids", async () => {
    const voice = await createModelsTool({ sessionKey: "agent:main:main", sandboxed: true }).execute("call", {
      action: "voice",
    });
    const anthropicStandIn = standInOf(voice, "anthropic");
    const codexStandIn = standInOf(voice, "openai-codex");

    for (const params of [
      { action: "create_pool", name: "Studio", accountOrder: [anthropicStandIn, codexStandIn, "anthropic:default"] },
      { action: "update_pool", poolId: "studio", accountOrder: [anthropicStandIn, "anthropic:default"] },
    ]) {
      const answer = await call(params, true);
      expectNoSecrets(answer);
      expect(answer).toMatchObject({ status: "ok", pool: { accountOrder: params.accountOrder } });
    }
    expect(mocks.poolCalls.map((entry) => [entry.action, entry.params.accountOrder])).toEqual([
      ["create_pool", [UUID_ID, EMAIL_ID, "anthropic:default"]],
      ["update_pool", [UUID_ID, "anthropic:default"]],
    ]);

    mocks.poolCalls.length = 0;
    for (const action of ["create_pool", "update_pool"] as const) {
      for (const given of [UUID_ID, EMAIL_ID, "anthropic:acct-0123456789"]) {
        expect(await call({ action, poolId: "studio", accountOrder: [given] }, true), `${action}:${given}`).toEqual({
          status: "error",
          error: "not_found",
          message: `No account "${given}". Use action=list to see the account ids.`,
        });
      }
    }
    expect(mocks.poolCalls).toEqual([]);

    const plain = await call({ action: "create_pool", name: "Studio", accountOrder: [UUID_ID] });
    expect(plain).toMatchObject({ status: "ok", pool: { accountOrder: [UUID_ID] } });
    expect(mocks.poolCalls.at(-1)?.params.accountOrder).toEqual([UUID_ID]);
  });

  it("gives a trusted caller the real ids", async () => {
    const plain = await call({ action: "pools" });
    expect(plain).toEqual({ status: "ok", pool: { id: "default", harnessSignInRefs: [MACHINE_ID] } });
    expect(await call({ action: "pools" }, false)).toEqual(plain);
  });
});

describe("harness_pools for a sandboxed caller", () => {
  const call = (params: Record<string, unknown>, sandboxed?: boolean) =>
    createHarnessPoolsTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      ...(sandboxed === undefined ? {} : { sandboxed }),
    }).execute("call", params);

  it("lists stand-ins, removes and orders by stand-in, and refuses unknown or raw ids", async () => {
    const listed = await call({ action: "list", harness: "claude" }, true);
    expectNoSecrets(listed);
    const standIn = standInOf(listed, "anthropic");

    expect(await call({ action: "remove", harness: "claude", profileId: standIn }, true)).toMatchObject({
      status: "ok",
      profileId: standIn,
    });
    await call({ action: "order", harness: "claude", order: [standIn, "anthropic:default"] }, true);
    const writes = mocks.requests.filter((request) => request.method !== "harnesses.pool.get");
    expect(writes.map((request) => [request.method, request.params.profileId ?? request.params.order])).toEqual([
      ["harnesses.pool.remove", UUID_ID],
      ["harnesses.pool.order", [UUID_ID, "anthropic:default"]],
    ]);

    mocks.requests.length = 0;
    for (const given of [UUID_ID, "anthropic:acct-0123456789"]) {
      expect(await call({ action: "remove", harness: "claude", profileId: given }, true)).toEqual({
        status: "error",
        error: "not_found",
        message: `No account "${given}". Use action=list to see the account ids.`,
      });
    }
    expect(mocks.requests).toEqual([]);
  });

  it("names no account by the operator's own name in any answer, and a trusted caller's as before", async () => {
    const listed = await call({ action: "list", harness: "claude" }, true);
    const listedId = standInOf(listed, "anthropic");
    const addableId = standInOf(listed, "openai-codex");
    for (const params of [
      { action: "add", harness: "claude", profileId: addableId },
      { action: "remove", harness: "claude", profileId: listedId },
      { action: "order", harness: "claude", order: [listedId] },
    ]) {
      const answer = await call(params, true);
      expect(answer, params.action).toMatchObject({ status: "ok" });
      expectNoSecrets(answer);
    }
    expect(await call({ action: "add", harness: "claude", profileId: EMAIL_ID })).toMatchObject({
      note: expect.stringContaining(`${NAME} is in`),
      list: expect.arrayContaining([expect.objectContaining({ label: NAME })]),
    });
  });

  it("gives a trusted caller the real ids", async () => {
    const plain = await call({ action: "list", harness: "claude" });
    const text = JSON.stringify(plain);
    expect(text).toContain(UUID_ID);
    expect(text).toContain(NAME);
    expect(text).toContain(EMAIL_ID);
    expect(await call({ action: "list", harness: "claude" }, false)).toEqual(plain);
  });
});
