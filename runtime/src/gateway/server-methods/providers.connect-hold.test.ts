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

  it("refuses a hold that is not a boolean", async () => {
    const [ok] = await connect(operatorUi, { holdBillingUses: "yes" });
    expect(ok).toBe(false);
    expect(written.upsert).not.toHaveBeenCalled();
  });
});
