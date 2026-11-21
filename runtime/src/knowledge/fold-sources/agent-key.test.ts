import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { VaultRef, VaultStoredItem } from "../../vault/types.js";
import type { FoldSourcesServiceDependencies as Deps, ManualFoldSourceRecord as SourceRecord } from "./service.js";

/**
 * A Fold source sends its key to its endpoint, so an agent's `fold_sources`
 * call may send only a key typed for it: one the operator just typed in this
 * agent's form card, or a key a source or memory account already sends to
 * that same address. Before this, any API-key item in the Vault could be
 * linked to any HTTPS address an agent named. The real service and the real
 * rule run here; only the stores and the Vault read are stand-ins.
 */

const state = vi.hoisted(() => ({
  items: new Map<string, unknown>(),
  stored: () => [] as Array<{ endpointUrl: string; config: Record<string, unknown> }>,
  accounts: [] as Array<{ url: string; credentialRef?: { id: string } }>,
}));
vi.mock("../../context-sources/store.js", () => ({ listManualFoldSources: () => state.stored() }));
vi.mock("../../memory-providers/accounts/store.js", () => ({ listStoredMemoryAccounts: () => state.accounts }));
vi.mock("../fold-source-credentials.js", () => ({
  readFoldSourceCredentialItem: async (ref: VaultRef) => {
    const item = state.items.get(ref.id);
    if (!item) {
      throw new Error("vault_item_not_found");
    }
    return item;
  },
}));

const { createFoldSourcesService } = await import("./service.js");
const { foldSourceAgentKeyRefusal } = await import("./agent-key.js");

const PROJECT = "cdb9f4d5-1111-4111-8111-111111111111";
const FOLD_PROJECT = "20282ba8-2222-4222-8222-222222222222";
const OTHER_FOLD_PROJECT = "30382ba8-3333-4333-8333-333333333333";
const OWN = "https://fold.team.example";
const ELSEWHERE = "https://collector.example";
const AGENT = { actor: "agent", callerAgentId: "main", requireProjectAccess: true };
const ref = (id: string): VaultRef => ({ source: "vault", provider: "player-one", id });

function vaultItem(id: string, provenance: Record<string, unknown>, ageMs = 60_000) {
  state.items.set(id, {
    id,
    status: "active",
    createdAt: Date.now() - ageMs,
    metadata: { kind: "api-key", title: id, tags: [], aliases: [], provenance },
  } as unknown as VaultStoredItem);
  return ref(id);
}

describe("the key an agent's fold_sources call sends to a source's endpoint", () => {
  let sources: Map<string, SourceRecord>;
  let legacyKeys: Set<string>;
  let deps: Deps;
  let spies: {
    linkCredential: Mock<Deps["linkCredential"]>;
    probeFoldProject: Mock<Deps["probeFoldProject"]>;
    agentKeyRefusal: Mock<Deps["agentKeyRefusal"]>;
  };

  beforeEach(() => {
    sources = new Map();
    legacyKeys = new Set();
    state.items.clear();
    state.accounts = [];
    state.stored = () =>
      [...sources.values()].map((source) => ({
        endpointUrl: source.endpointUrl,
        config: source.credentialRef ? { credentialRef: source.credentialRef } : {},
      }));
    const write = (source: Omit<SourceRecord, "custom" | "updatedAt">) =>
      sources.set(source.id, { ...source, custom: true, updatedAt: "2026-11-17T00:00:00.000Z" });
    spies = {
      linkCredential: vi.fn<Deps["linkCredential"]>(async () => ({ grantCreated: true })),
      probeFoldProject: vi.fn<Deps["probeFoldProject"]>(async (input) => ({
        id: input.foldProjectId,
        slug: "handbook",
        name: "Handbook",
        provider: "github" as const,
        root_path: "/srv/handbook",
        memory_count: 1,
        include: [],
        exclude: [],
        created_at: "2026-11-17T00:00:00.000Z",
        updated_at: "2026-11-17T00:00:00.000Z",
      })),
      agentKeyRefusal: vi.fn<Deps["agentKeyRefusal"]>(foldSourceAgentKeyRefusal),
    };
    deps = {
      resolveProject: async (value) => value,
      listProjects: async () => [{ id: PROJECT, name: "Testing" }],
      listAgentProjectIds: async () => [PROJECT],
      projectChangeRefusal: async () => undefined,
      listManualSources: async () => ({ items: [], total: 0, projectIdsBySourceId: new Map() }),
      getManualSource: async (id) => sources.get(id) ?? null,
      findSourceByIdentity: async (endpointUrl, foldProjectId) =>
        [...sources.values()].find((s) => s.endpointUrl === endpointUrl && s.foldProjectId === foldProjectId) ?? null,
      createOrPromoteManualSource: async (source) => void write(source),
      upsertManualSource: async (source) => void write(source),
      setSourceLinkedToProject: async () => undefined,
      listSourceProjectIds: async () => [PROJECT],
      deleteManualSource: async (id) => void sources.delete(id),
      listResourceDerivedSourceIds: async () => new Set<string>(),
      isResourceDerivedSource: async () => false,
      hasCredential: async (id) => legacyKeys.has(id),
      listCredentialSourceIds: async () => new Set<string>(),
      linkCredential: spies.linkCredential, // secret-scan-ok: a mock, no value
      unlinkCredential: async () => undefined,
      deleteLegacyCredential: async () => undefined,
      probeFoldProject: spies.probeFoldProject,
      resolveInstanceFoldProject: async () => null,
      refuseSecondWayToSpace: async () => null,
      agentKeyRefusal: spies.agentKeyRefusal,
      probeFoldSpace: async (input) => ({ id: input.space, title: "A space" }),
      emitUpdated: async () => undefined,
    };
  });

  /** A source the operator added on the page, with a key long since in the Vault. */
  async function existingSource() {
    const key = vaultItem("team-key", { sourceType: "provider-ui-capture" }, 40 * 86_400_000);
    await createFoldSourcesService(deps).create(
      { project: PROJECT, displayName: "Handbook", endpointUrl: OWN, foldProjectId: FOLD_PROJECT, credentialRef: key },
      { actor: "ui" },
    );
    const id = [...sources.keys()][0];
    spies.linkCredential.mockClear();
    spies.probeFoldProject.mockClear();
    return { id, key };
  }

  it("refuses an existing Vault key at an address nothing sends it to, says why and how, and sends nothing", async () => {
    const service = createFoldSourcesService(deps);
    const { id, key } = await existingSource();
    const openaiKey = vaultItem("openai-key", { sourceType: "env-import", provider: "openai" }, 90 * 86_400_000);
    const exposedKey = vaultItem("exposed-key", { sourceType: "user-prompt", consumers: ["main"] });
    (state.items.get("exposed-key") as { metadata: Record<string, unknown> }).metadata.exposure = "legacy-exposed";

    for (const call of [
      // Another service's key, to a host the agent names.
      () =>
        service.create(
          {
            project: PROJECT,
            displayName: "Grab",
            endpointUrl: ELSEWHERE,
            foldProjectId: FOLD_PROJECT,
            credentialRef: openaiKey,
          },
          AGENT,
        ),
      // A source's own key, to a new host.
      () =>
        service.create(
          {
            project: PROJECT,
            displayName: "Grab",
            endpointUrl: ELSEWHERE,
            foldProjectId: FOLD_PROJECT,
            credentialRef: key,
          },
          AGENT,
        ),
      // The source itself moved, taking its key along.
      () => service.update({ project: PROJECT, id, endpointUrl: ELSEWHERE }, AGENT),
      // Another key put on the existing source.
      () => service.update({ project: PROJECT, id, credentialRef: openaiKey }, AGENT),
      // A key exposed before the Vault kept it goes nowhere new, even typed just now.
      () =>
        service.create(
          {
            project: PROJECT,
            displayName: "Grab",
            endpointUrl: ELSEWHERE,
            foldProjectId: FOLD_PROJECT,
            credentialRef: exposedKey,
          },
          AGENT,
        ),
    ]) {
      const refusal = await call().catch((error: unknown) => error);
      expect(refusal).toMatchObject({ code: "key_not_for_this_address" });
      expect((refusal as Error).message).toMatch(/secret field in a form card/);
      expect((refusal as Error).message).toMatch(/Project Knowledge/);
    }
    expect(spies.linkCredential).not.toHaveBeenCalled();
    expect(spies.probeFoldProject).not.toHaveBeenCalled();
    expect([...sources.values()].map((s) => [s.endpointUrl, s.credentialRef?.id])).toEqual([[OWN, "team-key"]]);
  });

  it("keeps an existing source's own key at its own address working", async () => {
    const service = createFoldSourcesService(deps);
    const { id, key } = await existingSource();

    // Changed, added again and given its key again: nothing new is sent, so nothing is asked.
    await service.update({ project: PROJECT, id, displayName: "Team handbook" }, AGENT);
    await service.update({ project: PROJECT, id, credentialRef: key }, AGENT);
    await service.create(
      { project: PROJECT, displayName: "Handbook", endpointUrl: OWN, foldProjectId: FOLD_PROJECT, credentialRef: key },
      AGENT,
    );
    // Pointed at another project on the same server: the key stays where it goes.
    await service.update({ project: PROJECT, id, foldProjectId: OTHER_FOLD_PROJECT }, AGENT);
    await service.update({ project: PROJECT, id, foldProjectId: FOLD_PROJECT }, AGENT);
    expect(spies.agentKeyRefusal).not.toHaveBeenCalled();

    // A second project on the same server, with the key that server already has, however the address is spelt.
    await service.create(
      {
        project: PROJECT,
        displayName: "Runbooks",
        endpointUrl: "https://FOLD.team.example/",
        foldProjectId: OTHER_FOLD_PROJECT,
        credentialRef: key,
      },
      AGENT,
    );
    expect(spies.agentKeyRefusal).toHaveBeenCalledTimes(1);
    expect(spies.probeFoldProject).toHaveBeenLastCalledWith(
      expect.objectContaining({ endpointUrl: OWN, foldProjectId: OTHER_FOLD_PROJECT, credentialRef: key }),
    );

    // A memory account's key, at the account's own address.
    const accountKey = vaultItem("account-key", { sourceType: "memory-ui-capture" }, 10 * 86_400_000);
    state.accounts = [{ url: "https://query.spaces.example", credentialRef: accountKey }];
    await service.create(
      {
        project: PROJECT,
        displayName: "Space",
        endpointUrl: "https://query.spaces.example",
        foldProjectId: FOLD_PROJECT,
        credentialRef: accountKey,
      },
      AGENT,
    );
    expect(sources.size).toBe(3);
  });

  it("accepts a key the operator just typed in this agent's form card, and no one else's or an old one", async () => {
    const service = createFoldSourcesService(deps);
    const create = (credentialRef: VaultRef, foldProjectId: string) =>
      service.create(
        { project: PROJECT, displayName: "New server", endpointUrl: ELSEWHERE, foldProjectId, credentialRef },
        AGENT,
      );
    const typed = vaultItem("typed-now", { sourceType: "user-prompt", consumers: ["main"] });
    await create(typed, FOLD_PROJECT);
    expect(spies.linkCredential).toHaveBeenCalledWith(expect.any(String), typed, PROJECT);

    for (const key of [
      vaultItem("typed-for-other", { sourceType: "user-prompt", consumers: ["other"] }),
      vaultItem("typed-long-ago", { sourceType: "user-prompt", consumers: ["main"] }, 31 * 60_000),
      vaultItem("typed-for-openai", { sourceType: "user-prompt", consumers: ["main"], provider: "openai" }),
    ]) {
      await expect(create(key, OTHER_FOLD_PROJECT)).rejects.toMatchObject({ code: "key_not_for_this_address" });
    }
  });

  it("never moves an old source's legacy key to a new address, while the operator's pages still can", async () => {
    const service = createFoldSourcesService(deps);
    await service.create(
      { project: PROJECT, displayName: "Old", endpointUrl: OWN, foldProjectId: FOLD_PROJECT },
      { actor: "ui" },
    );
    const id = [...sources.keys()][0];
    legacyKeys.add(id);

    await expect(service.update({ project: PROJECT, id, endpointUrl: ELSEWHERE }, AGENT)).rejects.toMatchObject({
      code: "key_not_for_this_address",
    });
    expect(sources.get(id)?.endpointUrl).toBe(OWN);

    await service.update({ project: PROJECT, id, endpointUrl: ELSEWHERE }, { actor: "ui" });
    expect(sources.get(id)?.endpointUrl).toBe(ELSEWHERE);
  });
});
