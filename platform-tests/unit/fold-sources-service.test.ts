import { beforeEach, describe, expect, it, vi } from "vitest";
import type { VaultRef } from "player-one/plugin-sdk/vault";

import {
  createFoldSourcesService,
  normaliseFoldEndpoint,
  type FoldSourcesServiceDependencies,
  type ManualFoldSourceRecord,
} from "../../runtime/src/knowledge/fold-sources/service.js";
import { FoldSourcesError } from "../../runtime/src/knowledge/fold-sources/types.js";

const PROJECT_ID = "cdb9f4d5-1111-4111-8111-111111111111";
const FOLD_PROJECT_ID = "20282ba8-2222-4222-8222-222222222222";
const CAPTURED_REF = {
  source: "vault",
  provider: "player-one",
  id: "captured-fold-item",
} as const satisfies VaultRef;
const REPLACEMENT_REF = {
  source: "vault",
  provider: "player-one",
  id: "replacement-fold-item",
} as const satisfies VaultRef;

describe("Fold Sources service", () => {
  let sources: Map<string, ManualFoldSourceRecord>;
  let credentialRefs: Map<string, VaultRef>;
  let legacyCredentials: Set<string>;
  let links: Map<string, Set<string>>;
  let resourceDerivedSourceIds: Set<string>;
  /** Endpoints this instance registers, so a slug there can be resolved. */
  let instanceEndpoints: Set<string>;
  let deps: FoldSourcesServiceDependencies;

  beforeEach(() => {
    sources = new Map();
    credentialRefs = new Map();
    legacyCredentials = new Set();
    links = new Map();
    resourceDerivedSourceIds = new Set();
    instanceEndpoints = new Set(["https://fold.example.com"]);
    deps = {
      resolveProject: vi.fn(async (value) => {
        if (value === PROJECT_ID || value === "Testing") return PROJECT_ID;
        throw new Error("not found");
      }),
      listProjects: vi.fn(async () => [{ id: PROJECT_ID, name: "Testing" }]),
      listAgentProjectIds: vi.fn(async (agentId) => agentId === "main" ? [PROJECT_ID] : []),
      projectChangeRefusal: vi.fn(async () => undefined),
      listManualSources: vi.fn(async ({
        query,
        limit,
        offset,
        linkedProjectId,
        excludeSourceIds,
      }) => {
        const normalisedQuery = query.toLowerCase();
        const matching = [...sources.values()]
          .filter((source) => source.custom)
          .filter((source) => !(excludeSourceIds ?? []).includes(source.id))
          .filter((source) =>
            !linkedProjectId || (links.get(source.id) ?? new Set()).has(linkedProjectId))
          .filter((source) =>
            [source.displayName, source.endpointUrl, source.foldProjectId, source.id]
              .some((value) => value.toLowerCase().includes(normalisedQuery)))
          .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id));
        const items = matching.slice(offset, offset + limit);
        return {
          items,
          total: matching.length,
          projectIdsBySourceId: new Map(
            items.map((source) => [source.id, [...(links.get(source.id) ?? [])]]),
          ),
        };
      }),
      getManualSource: vi.fn(async (id) => sources.get(id) ?? null),
      findSourceByIdentity: vi.fn(async (endpointUrl, foldProjectId) =>
        [...sources.values()].find(
          (source) => source.endpointUrl === endpointUrl && source.foldProjectId === foldProjectId,
        ) ?? null),
      createOrPromoteManualSource: vi.fn(async (source, projectId) => {
        sources.set(source.id, { ...source, custom: true, updatedAt: "2026-07-16T00:00:00.000Z" });
        if (projectId) {
          const projectIds = links.get(source.id) ?? new Set<string>();
          projectIds.add(projectId);
          links.set(source.id, projectIds);
        }
      }),
      upsertManualSource: vi.fn(async (source) => {
        sources.set(source.id, { ...source, custom: true, updatedAt: "2026-07-16T00:00:00.000Z" });
      }),
      setSourceLinkedToProject: vi.fn(async (sourceId, projectId, linked) => {
        const projectIds = links.get(sourceId) ?? new Set<string>();
        if (linked) projectIds.add(projectId);
        else projectIds.delete(projectId);
        links.set(sourceId, projectIds);
      }),
      listSourceProjectIds: vi.fn(async (sourceId) => [...(links.get(sourceId) ?? [])]),
      deleteManualSource: vi.fn(async (id) => {
        sources.delete(id);
      }),
      listResourceDerivedSourceIds: vi.fn(async () => new Set(resourceDerivedSourceIds)),
      isResourceDerivedSource: vi.fn(async (id) => resourceDerivedSourceIds.has(id)),
      hasCredential: vi.fn(async (id) => legacyCredentials.has(id)),
      listCredentialSourceIds: vi.fn(async (ids: readonly string[]) =>
        new Set(ids.filter((id) => legacyCredentials.has(id)))),
      linkCredential: vi.fn(async (id, credentialRef) => {
        credentialRefs.set(id, credentialRef);
        return { grantCreated: true };
      }),
      unlinkCredential: vi.fn(async (id, credentialRef) => {
        if (credentialRefs.get(id)?.id === credentialRef.id) credentialRefs.delete(id);
      }),
      deleteLegacyCredential: vi.fn(async (id) => {
        legacyCredentials.delete(id);
      }),
      resolveInstanceFoldProject: vi.fn(async ({ endpointUrl, projectRef }) =>
        instanceEndpoints.has(endpointUrl)
          ? {
              id: FOLD_PROJECT_ID,
              slug: projectRef,
              name: "Customer handbook",
              provider: "github" as const,
              root_path: "/srv/customer-handbook",
              memory_count: 10,
              include: ["**/*"],
              exclude: [],
              created_at: "2026-07-16T00:00:00.000Z",
              updated_at: "2026-07-16T00:00:00.000Z",
            }
          : null),
      probeFoldProject: vi.fn(async (input) => ({
        id: input.foldProjectId,
        slug: "customer-handbook",
        name: "Customer handbook",
        provider: "github" as const,
        root_path: "/srv/customer-handbook",
        memory_count: 10,
        include: ["**/*"],
        exclude: [],
        created_at: "2026-07-16T00:00:00.000Z",
        updated_at: "2026-07-16T00:00:00.000Z",
      })),
      probeFoldSpace: vi.fn(async (input) => ({ id: input.space, title: "A space" })),
      refuseSecondWayToSpace: vi.fn(async () => null),
      agentKeyRefusal: vi.fn(async () => null),
      emitUpdated: vi.fn(async () => undefined),
    };
  });

  /**
   * Fold's own API takes an id OR a slug on every project route, and the slug
   * is what a person and an agent both have to hand after indexing. Today the
   * input validator refuses it before anything is opened, so the caller has to
   * go and look the UUID up. Pinned here as the behaviour the slug support
   * replaces, with the probe count as the evidence the refusal is a validation
   * and not a failed open.
   */
  it("resolves a slug to the durable project id before writing anything", async () => {
    const service = createFoldSourcesService(deps);

    const created = await service.create({
      project: PROJECT_ID,
      displayName: "Customer handbook",
      endpointUrl: "https://fold.example.com",
      foldProjectId: "customer-handbook",
    }, { actor: "ui" });

    expect(created.source.foldProjectId).toBe(FOLD_PROJECT_ID);
    // The identity lookup and the probe both key on the resolved id, never the
    // slug: a slug can be renamed out from under a stored row.
    expect(deps.findSourceByIdentity).toHaveBeenCalledWith("https://fold.example.com", FOLD_PROJECT_ID);
    expect(deps.probeFoldProject).toHaveBeenCalledWith(
      expect.objectContaining({ foldProjectId: FOLD_PROJECT_ID }),
    );
  });

  it("refuses a slug when the endpoint is not one this instance registers", async () => {
    instanceEndpoints.clear();
    const service = createFoldSourcesService(deps);

    await expect(service.create({
      project: PROJECT_ID,
      displayName: "Customer handbook",
      endpointUrl: "https://fold.example.com",
      foldProjectId: "customer-handbook",
    }, { actor: "ui" })).rejects.toMatchObject({ code: "fold_project_slug_unsupported" });
    expect(deps.probeFoldProject).not.toHaveBeenCalled();
  });

  it("refuses a project name that is neither an id nor a slug", async () => {
    const service = createFoldSourcesService(deps);

    await expect(service.create({
      project: PROJECT_ID,
      displayName: "Customer handbook",
      endpointUrl: "https://fold.example.com",
      foldProjectId: "Customer Handbook",
    }, { actor: "ui" })).rejects.toMatchObject({ code: "fold_project_id_invalid" });
    expect(deps.probeFoldProject).not.toHaveBeenCalled();
  });

  it("normalises safe endpoints and refuses insecure remote URLs", () => {
    expect(normaliseFoldEndpoint("https://fold.example.com///")).toBe(
      "https://fold.example.com",
    );
    expect(normaliseFoldEndpoint("http://localhost:3000/")).toBe("http://localhost:3000");
    expect(() => normaliseFoldEndpoint("http://fold.example.com")).toThrowError(
      expect.objectContaining({ code: "endpoint_url_insecure" }),
    );
    expect(() => normaliseFoldEndpoint("https://key@fold.example.com?a=1")).toThrowError(
      expect.objectContaining({ code: "endpoint_url_invalid" }),
    );
  });

  it.each(["raw-fold-secret", "vault:legacy-token"])(
    "rejects non-native credential refs before any service dependency sees them: %s",
    async (credentialRef) => {
      const service = createFoldSourcesService(deps);

      await expect(service.create(
        {
          project: PROJECT_ID,
          displayName: "Customer handbook",
          endpointUrl: "https://fold.example.com",
          foldProjectId: FOLD_PROJECT_ID,
          credentialRef: credentialRef as unknown as VaultRef,
        },
        { actor: "ui" },
      )).rejects.toMatchObject({ code: "invalid_credential_ref" });
      expect(deps.linkCredential).not.toHaveBeenCalled();
      expect(deps.probeFoldProject).not.toHaveBeenCalled();
    },
  );

  it("rejects the legacy plaintext service field", async () => {
    const service = createFoldSourcesService(deps);

    await expect(service.create(
      {
        project: PROJECT_ID,
        displayName: "Customer handbook",
        endpointUrl: "https://fold.example.com",
        foldProjectId: FOLD_PROJECT_ID,
        apiKey: "raw-fold-secret",
      } as any,
      { actor: "ui" },
    )).rejects.toMatchObject({ code: "raw_credential_rejected" });
    expect(deps.linkCredential).not.toHaveBeenCalled();
    expect(deps.probeFoldProject).not.toHaveBeenCalled();
  });

  it("creates, links and lists a manual source using only its native ref", async () => {
    const service = createFoldSourcesService(deps);
    const created = await service.create(
      {
        project: PROJECT_ID,
        displayName: "Customer handbook",
        endpointUrl: "https://fold.example.com/",
        foldProjectId: FOLD_PROJECT_ID,
        credentialRef: CAPTURED_REF,
        linkToProject: true,
      },
      { actor: "ui" },
    );

    expect(created.source).toMatchObject({
      displayName: "Customer handbook",
      endpointUrl: "https://fold.example.com",
      foldProjectId: FOLD_PROJECT_ID,
      hasApiKey: true,
      linkedToProject: true,
      linkedProjectCount: 1,
    });
    expect(JSON.stringify(created)).not.toContain("secret-fold-value");
    const listed = await service.list({ project: PROJECT_ID }, { actor: "ui" });
    expect(listed.items).toEqual([created.source]);
    expect(deps.linkCredential).toHaveBeenCalledWith(
      created.source.id,
      CAPTURED_REF,
      PROJECT_ID,
    );
    expect(deps.probeFoldProject).toHaveBeenCalledWith({
      sourceId: created.source.id,
      endpointUrl: "https://fold.example.com",
      foldProjectId: FOLD_PROJECT_ID,
      credentialRef: CAPTURED_REF,
      projectId: PROJECT_ID,
    });
    expect(sources.get(created.source.id)?.credentialRef).toEqual(CAPTURED_REF);
    expect(JSON.stringify(sources.get(created.source.id))).not.toContain("secret-fold-value");
  });

  it("updates display metadata without asking Fold or replacing the stored key", async () => {
    const service = createFoldSourcesService(deps);
    const created = await service.create(
      {
        project: PROJECT_ID,
        displayName: "Old name",
        endpointUrl: "https://fold.example.com",
        foldProjectId: FOLD_PROJECT_ID,
        credentialRef: CAPTURED_REF,
      },
      { actor: "ui" },
    );
    vi.mocked(deps.probeFoldProject).mockClear();
    vi.mocked(deps.linkCredential).mockClear();

    const updated = await service.update(
      { project: PROJECT_ID, id: created.source.id, displayName: "New name" },
      { actor: "ui" },
    );

    expect(updated.source.displayName).toBe("New name");
    expect(deps.probeFoldProject).not.toHaveBeenCalled();
    expect(deps.linkCredential).not.toHaveBeenCalled();
    expect(sources.get(created.source.id)?.credentialRef).toEqual(CAPTURED_REF);
  });

  it("replaces a native ref and revokes only the previous source grant", async () => {
    const service = createFoldSourcesService(deps);
    const created = await service.create(
      {
        project: PROJECT_ID,
        displayName: "Handbook",
        endpointUrl: "https://fold.example.com",
        foldProjectId: FOLD_PROJECT_ID,
        credentialRef: CAPTURED_REF,
      },
      { actor: "ui" },
    );
    vi.mocked(deps.unlinkCredential).mockClear();
    vi.mocked(deps.probeFoldProject).mockClear();

    const updated = await service.update(
      {
        project: PROJECT_ID,
        id: created.source.id,
        credentialRef: REPLACEMENT_REF,
      },
      { actor: "ui" },
    );

    expect(updated.source.hasApiKey).toBe(true);
    expect(sources.get(created.source.id)?.credentialRef).toEqual(REPLACEMENT_REF);
    expect(deps.probeFoldProject).toHaveBeenCalledWith(
      expect.objectContaining({ credentialRef: REPLACEMENT_REF }),
    );
    expect(deps.unlinkCredential).toHaveBeenCalledWith(created.source.id, CAPTURED_REF);
    expect(deps.deleteLegacyCredential).not.toHaveBeenCalled();
  });

  it("requires exact confirmation and removes every project link before deletion", async () => {
    const service = createFoldSourcesService(deps);
    const created = await service.create(
      {
        project: PROJECT_ID,
        displayName: "Customer handbook",
        endpointUrl: "https://fold.example.com",
        foldProjectId: FOLD_PROJECT_ID,
        credentialRef: CAPTURED_REF,
      },
      { actor: "ui" },
    );

    await expect(
      service.delete(
        { project: PROJECT_ID, id: created.source.id },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({ code: "delete_confirmation_required" });

    await expect(
      service.delete(
        { project: PROJECT_ID, id: created.source.id, confirm: created.source.id },
        { actor: "ui" },
      ),
    ).resolves.toEqual({ ok: true, id: created.source.id });
    expect(links.get(created.source.id)).toEqual(new Set());
    expect(credentialRefs.has(created.source.id)).toBe(false);
  });

  it("supports Fold endpoints which do not require an API key", async () => {
    const service = createFoldSourcesService(deps);

    const created = await service.create(
      {
        project: PROJECT_ID,
        displayName: "Local Fold",
        endpointUrl: "http://localhost:3000",
        foldProjectId: FOLD_PROJECT_ID,
      },
      { actor: "ui" },
    );

    expect(created.source.hasApiKey).toBe(false);
    expect(deps.probeFoldProject).toHaveBeenCalledWith(
      expect.objectContaining({
        endpointUrl: "http://localhost:3000",
        foldProjectId: FOLD_PROJECT_ID,
        credentialRef: undefined,
      }),
    );
  });

  it("reuses the saved credential when an existing source is connected again", async () => {
    const service = createFoldSourcesService(deps);
    const first = await service.create(
      {
        project: PROJECT_ID,
        displayName: "Handbook",
        endpointUrl: "https://fold.example.com",
        foldProjectId: FOLD_PROJECT_ID,
        credentialRef: CAPTURED_REF,
      },
      { actor: "ui" },
    );
    vi.mocked(deps.probeFoldProject).mockClear();

    const second = await service.create(
      {
        project: PROJECT_ID,
        displayName: "Renamed handbook",
        endpointUrl: "https://fold.example.com",
        foldProjectId: FOLD_PROJECT_ID,
      },
      { actor: "ui" },
    );

    expect(second.source.id).toBe(first.source.id);
    expect(deps.probeFoldProject).toHaveBeenCalledWith(
      expect.objectContaining({ credentialRef: CAPTURED_REF }),
    );
  });

  it("limits regular agents to projects they belong to", async () => {
    const service = createFoldSourcesService(deps);
    await expect(
      service.list(
        { project: PROJECT_ID },
        { actor: "agent", callerAgentId: "outsider", requireProjectAccess: true },
      ),
    ).rejects.toEqual(
      expect.objectContaining<Partial<FoldSourcesError>>({ code: "project_access_denied" }),
    );
  });

  it("does not expose another project's manual source to a regular agent", async () => {
    const service = createFoldSourcesService(deps);
    sources.set("other-source", {
      id: "other-source",
      displayName: "Other project",
      endpointUrl: "https://fold.example.com",
      foldProjectId: FOLD_PROJECT_ID,
      slug: "other-project",
      custom: true,
      updatedAt: "2026-07-16T00:00:00.000Z",
    });
    links.set("other-source", new Set(["other-project-id"]));

    const listed = await service.list(
      { project: PROJECT_ID },
      { actor: "agent", callerAgentId: "main", requireProjectAccess: true },
    );

    expect(listed.items).toEqual([]);
  });

  // Frank, 2026-11-20: the refusal on a source other projects use names who can
  // make the change, and for one that indexes a git repository, that a
  // repository space would give it a description agents see.
  it("refuses a change to a source another project uses, naming the operator's page and the main agent", async () => {
    const service = createFoldSourcesService(deps);
    vi.mocked(deps.listAgentProjectIds).mockImplementation(async (agentId) =>
      agentId === "helper" ? [PROJECT_ID] : agentId === "main" ? [PROJECT_ID, "other-project-id"] : []);
    sources.set("shared-source", {
      id: "shared-source",
      displayName: "Handbook",
      endpointUrl: "https://fold.example.com",
      foldProjectId: FOLD_PROJECT_ID,
      slug: "handbook",
      custom: true,
      updatedAt: "2026-07-16T00:00:00.000Z",
    });
    links.set("shared-source", new Set([PROJECT_ID, "other-project-id"]));
    const helper = { actor: "agent", callerAgentId: "helper", requireProjectAccess: true } as const;

    await expect(
      service.update({ project: PROJECT_ID, id: "shared-source", displayName: "Renamed" }, helper),
    ).rejects.toMatchObject({
      code: "source_access_denied",
      message: expect.stringContaining("tried to change the Fold Source \"Handbook\" (shared-source)"),
    });
    await expect(
      service.delete({ project: PROJECT_ID, id: "shared-source", confirm: "shared-source" }, helper),
    ).rejects.toMatchObject({
      code: "source_access_denied",
      message: expect.stringContaining(
        "The operator can, on a project's Fold Sources page, or the main agent can, with fold_sources id=shared-source.",
      ),
    });
    expect(sources.get("shared-source")?.displayName).toBe("Handbook");

    // The main agent, in every project, is the one the step names.
    await expect(
      service.update(
        { project: PROJECT_ID, id: "shared-source", displayName: "Renamed" },
        { ...helper, callerAgentId: "main" },
      ),
    ).resolves.toMatchObject({ ok: true });
  });

  it("adds the repository space step for a shared source whose project indexes a git repository", async () => {
    const service = createFoldSourcesService(deps);
    vi.mocked(deps.listAgentProjectIds).mockImplementation(async (agentId) => (agentId === "helper" ? [PROJECT_ID] : []));
    sources.set("shared-repo", {
      id: "shared-repo",
      displayName: "Arc",
      endpointUrl: "https://fold.example.com",
      foldProjectId: FOLD_PROJECT_ID,
      slug: "arc",
      repository: { owner: "example-org", repo: "arc", branch: "main" },
      custom: true,
      updatedAt: "2026-07-16T00:00:00.000Z",
    });
    links.set("shared-repo", new Set([PROJECT_ID, "other-project-id"]));

    await expect(
      service.delete(
        { project: PROJECT_ID, id: "shared-repo", confirm: "shared-repo" },
        { actor: "agent", callerAgentId: "helper", requireProjectAccess: true },
      ),
    ).rejects.toMatchObject({
      code: "source_access_denied",
      message: expect.stringContaining(
        "It indexes the git repository example-org/arc: linked as a repository space instead, it has a description agents see.",
      ),
    });
  });

  it("leaves a memory connected from a memory account to the operator, even with no project link to check", async () => {
    const service = createFoldSourcesService(deps);
    sources.set("account-memory", {
      id: "account-memory",
      displayName: "Launch notes",
      endpointUrl: "https://fold.example.com",
      foldProjectId: FOLD_PROJECT_ID,
      slug: "launch-notes",
      credentialRef: CAPTURED_REF,
      memory: { space: "launch-notes", account: "fold-cloud:1" },
      custom: true,
      updatedAt: "2026-11-15T00:00:00.000Z",
    });
    const agent = { actor: "agent", callerAgentId: "main", requireProjectAccess: true };
    for (const call of [
      () => service.update({ project: PROJECT_ID, id: "account-memory", endpointUrl: "https://elsewhere.example.com" }, agent),
      () => service.delete({ project: PROJECT_ID, id: "account-memory", confirm: "account-memory" }, agent),
      () =>
        service.create(
          { project: PROJECT_ID, displayName: "Mine now", endpointUrl: "https://fold.example.com", foldProjectId: FOLD_PROJECT_ID },
          agent,
        ),
    ]) {
      await expect(call()).rejects.toEqual(
        expect.objectContaining<Partial<FoldSourcesError>>({ code: "source_is_account_memory" }),
      );
    }
    expect(deps.probeFoldProject).not.toHaveBeenCalled();
    // The operator's own pages still change it.
    await service.update({ project: PROJECT_ID, id: "account-memory", displayName: "Launch" }, { actor: "ui" });
    expect(sources.get("account-memory")?.displayName).toBe("Launch");
  });

  it("searches and paginates in the store with query-bound cursors and bulk metadata", async () => {
    for (const [id, displayName] of [
      ["source-a", "Alpha handbook"],
      ["source-b", "Beta handbook"],
      ["source-c", "Gamma notes"],
    ] as const) {
      sources.set(id, {
        id,
        displayName,
        endpointUrl: `https://${id}.example.com`,
        foldProjectId: `${id === "source-a" ? "1" : id === "source-b" ? "2" : "3"}0282ba8-2222-4222-8222-222222222222`,
        slug: id,
        custom: true,
        updatedAt: "2026-07-16T00:00:00.000Z",
      });
      links.set(id, new Set([PROJECT_ID]));
    }
    legacyCredentials.add("source-b");
    const service = createFoldSourcesService(deps);

    const first = await service.list(
      { project: PROJECT_ID, query: "handbook", limit: 1 },
      { actor: "ui" },
    );
    expect(first.items.map((item) => item.id)).toEqual(["source-a"]);
    expect(first.total).toBe(2);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await service.list(
      { project: PROJECT_ID, query: "HANDBOOK", limit: 1, cursor: first.nextCursor! },
      { actor: "ui" },
    );
    expect(second.items).toEqual([
      expect.objectContaining({ id: "source-b", hasApiKey: true }),
    ]);
    expect(second.nextCursor).toBeNull();
    expect(deps.listSourceProjectIds).not.toHaveBeenCalled();
    expect(deps.hasCredential).not.toHaveBeenCalled();
    expect(deps.listCredentialSourceIds).toHaveBeenCalledTimes(2);

    await expect(
      service.list(
        { project: PROJECT_ID, query: "notes", limit: 1, cursor: first.nextCursor! },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({ code: "invalid_cursor" });
  });

  it("does not promote or directly link a resource-derived Fold identity", async () => {
    sources.set("fold:memory", {
      id: "fold:memory",
      displayName: "Memory index",
      endpointUrl: "https://fold.example.com",
      foldProjectId: FOLD_PROJECT_ID,
      slug: "memory-index",
      custom: false,
      updatedAt: "2026-07-16T00:00:00.000Z",
    });
    resourceDerivedSourceIds.add("fold:memory");
    const service = createFoldSourcesService(deps);

    await expect(
      service.create(
        {
          project: PROJECT_ID,
          displayName: "Duplicate standalone source",
          endpointUrl: "https://fold.example.com",
          foldProjectId: FOLD_PROJECT_ID,
          linkToProject: true,
        },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({ code: "resource_source_derived" });
    expect(deps.probeFoldProject).not.toHaveBeenCalled();
    expect(deps.createOrPromoteManualSource).not.toHaveBeenCalled();
  });

  it("lists only explicit custom sources and excludes resource-derived rows at the store seam", async () => {
    for (const [id, custom] of [
      ["custom", true],
      ["derived-custom", true],
      ["catalogue", false],
    ] as const) {
      sources.set(id, {
        id,
        displayName: id,
        endpointUrl: `https://${id}.example.com`,
        foldProjectId: `00000000-0000-4000-8000-${String(sources.size + 1).padStart(12, "0")}`,
        slug: id,
        custom,
        updatedAt: "2026-07-16T00:00:00.000Z",
      });
      links.set(id, new Set([PROJECT_ID]));
    }
    resourceDerivedSourceIds.add("derived-custom");
    const service = createFoldSourcesService(deps);

    const listed = await service.list({ project: PROJECT_ID }, { actor: "ui" });

    expect(listed.items.map((source) => source.id)).toEqual(["custom"]);
    expect(deps.listManualSources).toHaveBeenCalledWith(
      expect.objectContaining({ excludeSourceIds: ["derived-custom"] }),
    );
  });

  it("rejects updates and deletion after a custom source becomes resource-derived", async () => {
    sources.set("derived-custom", {
      id: "derived-custom",
      displayName: "Derived custom",
      endpointUrl: "https://derived.example.com",
      foldProjectId: FOLD_PROJECT_ID,
      slug: "derived-custom",
      custom: true,
      updatedAt: "2026-07-16T00:00:00.000Z",
    });
    resourceDerivedSourceIds.add("derived-custom");
    const service = createFoldSourcesService(deps);

    await expect(service.update(
      { project: PROJECT_ID, id: "derived-custom", displayName: "Changed" },
      { actor: "ui" },
    )).rejects.toMatchObject({ code: "resource_source_derived" });
    await expect(service.delete(
      { project: PROJECT_ID, id: "derived-custom", confirm: "derived-custom" },
      { actor: "ui" },
    )).rejects.toMatchObject({ code: "resource_source_derived" });
    expect(deps.upsertManualSource).not.toHaveBeenCalled();
    expect(deps.deleteManualSource).not.toHaveBeenCalled();
  });

  it("promotes a discovered catalogue identity only through explicit creation", async () => {
    sources.set("catalogue", {
      id: "catalogue",
      displayName: "Discovered catalogue",
      endpointUrl: "https://catalogue.example.com",
      foldProjectId: FOLD_PROJECT_ID,
      slug: "catalogue",
      custom: false,
      updatedAt: "2026-07-16T00:00:00.000Z",
    });
    const service = createFoldSourcesService(deps);

    const created = await service.create(
      {
        project: PROJECT_ID,
        displayName: "Promoted catalogue",
        endpointUrl: "https://catalogue.example.com",
        foldProjectId: FOLD_PROJECT_ID,
      },
      { actor: "ui" },
    );

    expect(created.source).toMatchObject({
      id: "catalogue",
      displayName: "Promoted catalogue",
      linkedToProject: true,
    });
    expect(deps.createOrPromoteManualSource).toHaveBeenCalledWith(
      expect.objectContaining({ id: "catalogue" }),
      PROJECT_ID,
    );
  });
});
