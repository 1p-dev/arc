// Trust review of arc #774 (A-1201-11) on providers.connect: a label in the plan accounts' own space
// (`player-one-provider:plan-...`) is refused (P2-3), any write naming Player One Trial is refused as a managed
// provider (D-1207), and a Player One AI plan's Vault key links to no account, on Player One Provider or on a cliproxy
// router at its address (P1-1). Nothing is linked or written when refused.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { getProvider, setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext, VaultRef } from "../../vault/types.js";
import { ErrorCodes } from "../protocol/index.js";
import { providersHandlers } from "./providers.js";

const mocks = vi.hoisted(() => ({
  vaultService: null as VaultService | null,
  upserts: [] as string[],
}));

vi.mock("../../vault/runtime.js", () => ({
  getVaultService: async () => {
    if (!mocks.vaultService) {
      throw new Error("vault service not initialized");
    }
    return mocks.vaultService;
  },
}));

vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => ({ version: 1, profiles: {} }),
  upsertAuthProfileWithLock: async (input: { profileId: string }) => {
    mocks.upserts.push(input.profileId);
    return { version: 1, profiles: {} };
  },
}));

vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: () => ({ cleared: [], failed: [] }),
}));

type RespondCall = [boolean, unknown?, { code: number; message: string; details?: unknown }?];

async function call(method: string, params: Record<string, unknown>): Promise<RespondCall> {
  const respond = vi.fn();
  await providersHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as RespondCall;
}

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  projectId: "project-a",
  operator: true,
  consumer: "test",
  purpose: "plan key connect test",
};

const RESERVED =
  "Labels starting with plan- on Player One Provider or Player One Trial are reserved for Player One plans; choose another label.";
const MANAGED =
  "Player One AI is managed for you: its accounts come only from its own service, so there is nothing to connect, add or sign in to.";

describe("providers.connect and Player One AI plan accounts", () => {
  let root: string;
  let store: VaultStore;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-plan-keys-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 5) },
        protection: "memory",
      }),
    });
    mocks.vaultService = new VaultService({ store });
    await mocks.vaultService.initialize();
    mocks.upserts = [];
  });

  afterEach(() => {
    setProvidersDbPathForTests(null);
    store.close();
    mocks.vaultService = null;
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function operatorKey(): Promise<VaultRef> {
    const item = await mocks.vaultService!.createItem(operator, {
      metadata: {
        kind: "api-key",
        title: "Player One Provider client key",
        tags: [],
        aliases: [],
        provenance: { sourceType: "provider-ui-capture", sourceId: "capture:1", provider: "player-one-provider" },
      },
      material: Buffer.from("operator-fixture-material", "utf8"), // secret-scan-ok: inert fixture
    });
    return { source: "vault", provider: "player-one", id: item.id };
  }

  async function planKey(): Promise<{ ref: VaultRef; version: number }> {
    const item = await mocks.vaultService!.createItem(operator, {
      metadata: {
        kind: "api-key",
        exposure: "secure-only",
        title: "Player One AI plan key (Free trial)",
        tags: ["managed", "player-one-ai", "provider", "player-one-trial"],
        aliases: ["player-one-trial:plan-trial"],
        provenance: {
          sourceType: "player-one-plan",
          sourceId: "player-one-plan:trial",
          sourceName: "Free trial",
          provider: "player-one-trial",
          consumers: ["provider:player-one-trial"],
        },
      },
      material: Buffer.from("plan-fixture-material", "utf8"), // secret-scan-ok: inert fixture
    });
    return { ref: { source: "vault", provider: "player-one", id: item.id }, version: item.currentVersion };
  }

  it("refuses a plan- label on Player One Provider, whatever its case or spelling", async () => {
    const credentialRef = await operatorKey();
    for (const profileLabel of ["plan-trial", "plan-work", "Plan-Trial", " PLAN-x ", "plan-a.b"]) {
      const [ok, , error] = await call("providers.connect", {
        provider: { id: "player-one-provider", type: "player-one-provider" },
        credentialRef,
        profileLabel,
        projectId: "project-a",
      });
      expect(ok).toBe(false);
      expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
      expect(error?.message).toBe(RESERVED);
    }
    expect(mocks.upserts).toEqual([]);
    const item = await mocks.vaultService!.getManagedItem(operator, credentialRef.id);
    expect(item.metadata.aliases).toEqual([]);
  });

  it.skipIf(!isOptionalAddonPresent("player-one-trial"))(
    "refuses any connect naming Player One Trial, plan- label or not, as a managed provider",
    async () => {
      const credentialRef = await operatorKey();
      for (const profileLabel of ["plan-trial", "Plan-Trial", "default", undefined]) {
        const [ok, , error] = await call("providers.connect", {
          provider: { id: "player-one-trial", type: "player-one-trial" },
          credentialRef,
          ...(profileLabel === undefined ? {} : { profileLabel }),
          projectId: "project-a",
        });
        expect(ok).toBe(false);
        expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
        expect(error?.message).toBe(MANAGED);
      }
      expect(mocks.upserts).toEqual([]);
      expect(getProvider("player-one-trial")).toBeUndefined();
      const item = await mocks.vaultService!.getManagedItem(operator, credentialRef.id);
      expect(item.metadata.aliases).toEqual([]);
    },
  );

  it("keeps plan- labels open on other providers", async () => {
    const credentialRef = await operatorKey();
    const [, , error] = await call("providers.connect", {
      provider: { id: "player-one-provider", type: "player-one-provider" },
      credentialRef,
      profileLabel: "planning",
      projectId: "project-a",
    });
    expect(error?.message ?? "").not.toBe(RESERVED);
  });

  it("refuses a plan's key for player-one-provider:other, and leaves the key as it was", async () => {
    const plan = await planKey();
    const [ok, , error] = await call("providers.connect", {
      provider: { id: "player-one-provider", type: "player-one-provider" },
      credentialRef: plan.ref,
      profileLabel: "other",
      projectId: "project-a",
    });
    expect(ok).toBe(false);
    expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(error?.message).toBe("This key belongs to Player One and cannot be linked to an account.");
    expect((error?.details as { keyLinkConfirm?: unknown } | undefined)?.keyLinkConfirm).toBeUndefined();
    expect(mocks.upserts).toEqual([]);
    const item = await mocks.vaultService!.getManagedItem(operator, plan.ref.id);
    expect(item.metadata.aliases).toEqual(["player-one-trial:plan-trial"]);
    expect(item.currentVersion).toBe(plan.version);
  });

  it("refuses a plan's key for cliproxy at https://providers.1p.dev with no confirm offered", async () => {
    const plan = await planKey();
    const [ok, , error] = await call("providers.connect", {
      provider: { id: "cliproxy", type: "cliproxy", baseUrl: "https://providers.1p.dev" },
      credentialRef: plan.ref,
      projectId: "project-a",
      requestedBy: "main",
    });
    expect(ok).toBe(false);
    expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(error?.message).toBe("This key belongs to Player One and cannot be linked to an account.");
    // No key-link facts: the agent's providers tool turns those into a confirm step.
    expect((error?.details as { keyLinkConfirm?: unknown } | undefined)?.keyLinkConfirm).toBeUndefined();
    expect(mocks.upserts).toEqual([]);
    expect(getProvider("cliproxy")).toBeUndefined();
  });

  it("refuses a discovery with a plan's key by its ref", async () => {
    const plan = await planKey();
    const [ok, , error] = await call("providers.discover", {
      provider: { id: "player-one-provider", type: "player-one-provider", baseUrl: "https://providers.1p.dev/v1" },
      credentialRef: plan.ref,
      projectId: "project-a",
    });
    expect(ok).toBe(false);
    expect(error?.message).toBe("This key belongs to Player One and cannot be linked to an account.");
  });
});
