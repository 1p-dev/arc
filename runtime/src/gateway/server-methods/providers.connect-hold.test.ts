/**
 * providers.connect and the last step of adding a key (the routing experience):
 * no call an agent makes leaves a use that bills automatic, so an agent's
 * connect is held whatever it asks, and the operator's is held when they ask
 * (the Add provider dialog does), and not otherwise (the command line).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeProvidersStore, setProvidersDbPathForTests } from "../../agents/providers/store.js";
import type { GatewayClient } from "./types.js";

const written = vi.hoisted(() => ({ upsert: vi.fn(async (_params: unknown) => ({ profiles: {} })) }));

vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  upsertAuthProfileWithLock: written.upsert,
}));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  linkProviderVaultCredential: vi.fn(async () => ({
    ref: { source: "vault", provider: "player-one", id: "item" },
    sourceId: "src",
  })),
}));
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));

const { providersHandlers } = await import("./providers.js");

function client(id: string, displayName?: string): GatewayClient {
  return { connect: { client: { id, displayName, version: "1", platform: "test", mode: "ui" } } } as GatewayClient;
}
const operatorUi = client("player-one-control-ui", "Player One");
const agentTool = client("gateway-client", "agent");

async function connect(who: GatewayClient | null, extra: Record<string, unknown> = {}) {
  const respond = vi.fn();
  await providersHandlers["providers.connect"]({
    params: {
      provider: { id: "openai", type: "openai", enabled: true },
      credentialRef: { source: "vault", provider: "player-one", id: "captured-item" },
      ...extra,
    },
    respond: respond as never,
    context: {} as never,
    client: who,
    req: { type: "req", id: "1", method: "providers.connect" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, unknown?, { message?: string }?];
}

describe("providers.connect holds a new key's uses that can bill", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-connect-hold-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    written.upsert.mockClear();
  });
  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("holds an agent's connect whether or not it asks", async () => {
    for (const extra of [{}, { holdBillingUses: false }]) {
      written.upsert.mockClear();
      expect((await connect(agentTool, extra))[0]).toBe(true);
      expect(written.upsert).toHaveBeenCalledWith(expect.objectContaining({ holdBillingUses: true }));
    }
  });

  it("holds the operator's connect when the dialog asks, and takes the default at once when nothing asks", async () => {
    expect((await connect(operatorUi, { holdBillingUses: true }))[0]).toBe(true);
    expect(written.upsert).toHaveBeenLastCalledWith(expect.objectContaining({ holdBillingUses: true }));
    expect((await connect(operatorUi))[0]).toBe(true);
    expect(written.upsert.mock.calls.at(-1)?.[0]).not.toHaveProperty("holdBillingUses");
  });

  it("leaves whether an account is on a plan to the operator where it is unless declined, and holds every use", async () => {
    const provider = { id: "cloud-ollama", type: "cloud-ollama", enabled: true };
    expect((await connect(agentTool, { provider }))[0]).toBe(true);
    const held = written.upsert.mock.calls.at(-1)?.[0] as { credential: { metadata?: Record<string, unknown> } };
    expect(held).toMatchObject({ holdBillingUses: true, holdEveryUse: true });
    expect(held.credential.metadata).not.toHaveProperty("accountPlan");

    expect((await connect(operatorUi, { provider, accountPlan: true }))[0]).toBe(true);
    const own = written.upsert.mock.calls.at(-1)?.[0] as { credential: { metadata?: Record<string, unknown> } };
    expect(own).not.toHaveProperty("holdEveryUse");
    expect(own.credential.metadata).toMatchObject({ accountPlan: "on" });
  });

  it.each([
    ["synthetic", "is on a plan"],
    ["cloud-ollama", "has a paid plan"],
  ])("takes the answer about %s from the operator alone, and connects nothing with anyone else's", async (id, asks) => {
    const provider = { id, type: id, enabled: true };
    for (const who of [agentTool, null]) {
      const refused = await connect(who, { provider, accountPlan: false });
      expect([refused[0], refused[2]?.message]).toEqual([
        false,
        expect.stringContaining(`Only the operator says whether this account ${asks}`),
      ]);
    }
    expect(written.upsert).not.toHaveBeenCalled();

    expect((await connect(operatorUi, { provider, accountPlan: false }))[0]).toBe(true);
    const call = written.upsert.mock.calls.at(-1)?.[0] as { credential: { metadata?: Record<string, unknown> } };
    expect(call.credential.metadata?.accountPlan).toBe("off");
  });

  it("judges chat beside the free trial inside an agent's write, and never the operator's", async () => {
    expect((await connect(agentTool))[0]).toBe(true);
    expect(written.upsert.mock.calls.at(-1)?.[0]).toHaveProperty("aroundWrite", expect.any(Function));
    expect((await connect(operatorUi))[0]).toBe(true);
    expect(written.upsert.mock.calls.at(-1)?.[0]).not.toHaveProperty("aroundWrite");
  });

  it("judges the operator's plan answer inside the write when it says the account is on a plan", async () => {
    const provider = { id: "synthetic", type: "synthetic", enabled: true };
    for (const [accountPlan, judged] of [
      [true, true],
      [false, false],
    ] as const) {
      expect((await connect(operatorUi, { provider, accountPlan }))[0]).toBe(true);
      expect(Object.hasOwn(written.upsert.mock.calls.at(-1)?.[0] as object, "aroundWrite")).toBe(judged);
    }
  });

  it("refuses a hold that is not a boolean", async () => {
    const [ok] = await connect(operatorUi, { holdBillingUses: "yes" });
    expect(ok).toBe(false);
    expect(written.upsert).not.toHaveBeenCalled();
  });
});
