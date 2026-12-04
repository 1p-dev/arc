import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { otherProviderKeyLink } from "./provider-credential-destination.js";
import {
  deleteProviderVaultCredentials,
  linkProviderVaultCredential,
  ProviderKeyLinkConfirmNeededError,
  ProviderVaultCredentialInputError,
  withValidatedProviderVaultCredential,
} from "./provider-credentials.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

// Trust review of arc #774 (A-1201-11), P1-1: a key the platform owns (a Player One AI plan's key, the Groq key Player
// One Voice transcribes with) is Player One's, not the operator's, so no account link takes it, confirmed or not; and
// removing a plan account deletes its plan's key at once instead of leaving it in the Vault.

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  projectId: "project-a",
  operator: true,
  consumer: "test",
  purpose: "test platform-managed keys",
};

const SERVICE = "https://providers.1p.dev";
const PLAYER_ONE_PROVIDER = {
  ownEndpoint: true,
  knownProvider: true,
  ownBaseUrl: SERVICE,
  official: [SERVICE, `${SERVICE}/v1`, `${SERVICE}/v1beta`],
};
const REFUSED = /This key belongs to Player One and cannot be linked to an account/;

describe("platform-managed Vault keys and account links", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-platform-managed-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** A plan's key as the plan check stores it (`agents/providers/player-one-plans.ts`, `planItemMetadata`). */
  const planKey = () =>
    service.createItem(operator, {
      metadata: {
        kind: "api-key",
        exposure: "secure-only",
        title: "Player One AI plan key (Free trial)",
        tags: ["managed", "player-one-ai", "provider", "player-one-provider"],
        aliases: ["player-one-provider:plan-trial"],
        provenance: {
          sourceType: "player-one-plan",
          sourceId: "player-one-plan:trial",
          sourceName: "Free trial",
          provider: "player-one-provider",
          consumers: ["provider:player-one-provider"],
        },
      },
      material: Buffer.from("plan-key-fixture-material", "utf8"), // secret-scan-ok: inert fixture
    });

  /** Player One Voice's Groq key as the boot sync stores it (`managed-infrastructure-credentials.ts`). */
  const voiceKey = () =>
    service.createItem(operator, {
      metadata: {
        kind: "api-key",
        exposure: "secure-only",
        title: "Player One Provider voice key",
        tags: ["managed", "infrastructure", "provider", "groq", "voice", "speech-to-text"],
        aliases: ["GROQ_API_KEY"],
        provenance: {
          sourceType: "managed-infrastructure-env",
          sourceId: "managed-infrastructure-env:GROQ_API_KEY",
          sourceName: "GROQ_API_KEY",
          provider: "groq",
          consumers: ["provider:player-one-voice"],
        },
      },
      material: Buffer.from("voice-key-fixture-material", "utf8"), // secret-scan-ok: inert fixture
    });

  const link = (id: string, provider: string, label: string, destination: Record<string, unknown>) =>
    linkProviderVaultCredential(
      {
        provider,
        label,
        ref: { source: "vault", provider: "player-one", id },
        projectId: "project-a",
        destination: { ownEndpoint: false, official: [], knownProvider: false, ...destination } as never,
      },
      { service, context: operator },
    );

  async function expectPlainRefusal(attempt: Promise<unknown>): Promise<void> {
    const error = await attempt.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderVaultCredentialInputError);
    // A refusal, never a confirm step: there is nothing for anyone to confirm.
    expect(error).not.toBeInstanceOf(ProviderKeyLinkConfirmNeededError);
    expect((error as Error).message).toMatch(REFUSED);
  }

  it("refuses a plan's key for another Player One Provider account, and changes nothing on it", async () => {
    const item = await planKey();
    const grantsBefore = await service.listItemGrants(operator, item.id);
    await expectPlainRefusal(link(item.id, "player-one-provider", "unmasked", PLAYER_ONE_PROVIDER));
    await expectPlainRefusal(link(item.id, "player-one-provider", "other", PLAYER_ONE_PROVIDER));
    const after = await service.getManagedItem(operator, item.id);
    expect(after.metadata.aliases).toEqual(["player-one-provider:plan-trial"]);
    expect(after.currentVersion).toBe(item.currentVersion);
    expect(await service.listItemGrants(operator, item.id)).toEqual(grantsBefore);
  });

  it("refuses a plan's key for cliproxy at providers.1p.dev, confirmed or not, without offering a confirm", async () => {
    const item = await planKey();
    const usedVia = (provider: string, itemId: string) =>
      provider === "player-one-provider" && itemId === item.id ? [SERVICE] : [];
    const cliproxy = { baseUrl: SERVICE, itemEndpointsVia: usedVia };
    await expectPlainRefusal(link(item.id, "cliproxy", "default", cliproxy));
    await expectPlainRefusal(
      link(item.id, "cliproxy", "default", { ...cliproxy, confirmedLink: { itemId: item.id, host: SERVICE } }),
    );
    // The confirm path's own rule says the same, so no caller of it can build a confirm for the key.
    expect(
      otherProviderKeyLink({
        provider: "cliproxy",
        originalProvider: "player-one-provider",
        item,
        destination: { ...cliproxy, ownEndpoint: false, official: [], knownProvider: false },
      }),
    ).toEqual({ problem: expect.stringMatching(REFUSED) });
  });

  it("never hands a plan's key to a discovery probe by its ref", async () => {
    const item = await planKey();
    const use = vi.fn(async () => "listed");
    await expectPlainRefusal(
      withValidatedProviderVaultCredential(
        {
          provider: "player-one-provider",
          ref: { source: "vault", provider: "player-one", id: item.id },
          projectId: "project-a",
          destination: { ...PLAYER_ONE_PROVIDER, baseUrl: `${SERVICE}/v1` },
        },
        use,
        { service, context: operator },
      ),
    );
    expect(use).not.toHaveBeenCalled();
  });

  it("refuses Player One Voice's Groq key for a Groq account", async () => {
    const item = await voiceKey();
    await expectPlainRefusal(
      link(item.id, "groq", "default", {
        ownEndpoint: true,
        knownProvider: true,
        ownBaseUrl: "https://api.groq.com/openai/v1",
        official: ["https://api.groq.com/openai/v1"],
      }),
    );
    expect((await service.getManagedItem(operator, item.id)).metadata.aliases).toEqual(["GROQ_API_KEY"]);
  });

  it("deletes a plan's key when its account is removed", async () => {
    const item = await planKey();
    const removed = await deleteProviderVaultCredentials(
      {
        provider: "player-one-provider",
        labels: ["plan-trial"],
        profileIds: ["player-one-provider:plan-trial"],
      },
      { service, context: operator },
    );
    expect(removed).toEqual([item.id]);
    const left = await service.getManagedItem(operator, item.id).then(
      (found) => found.status,
      () => "gone",
    );
    expect(left).not.toBe("active");
  });

  it("leaves another plan's key when one plan account is removed", async () => {
    const item = await planKey();
    const removed = await deleteProviderVaultCredentials(
      {
        provider: "player-one-provider",
        labels: ["plan-work"],
        profileIds: ["player-one-provider:plan-work"],
      },
      { service, context: operator },
    );
    expect(removed).toEqual([]);
    expect((await service.getManagedItem(operator, item.id)).status).toBe("active");
  });
});
