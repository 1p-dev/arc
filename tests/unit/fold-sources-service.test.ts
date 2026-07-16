import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createFoldSourcesService,
  normaliseFoldEndpoint,
  type FoldSourcesServiceDependencies,
  type ManualFoldSourceRecord,
} from "../../plugin/src/fold-sources/service.js";
import { FoldSourcesError } from "../../plugin/src/fold-sources/types.js";

const PROJECT_ID = "cdb9f4d5-1111-4111-8111-111111111111";
const FOLD_PROJECT_ID = "20282ba8-2222-4222-8222-222222222222";

describe("Fold Sources service", () => {
  let sources: Map<string, ManualFoldSourceRecord>;
  let credentials: Map<string, string>;
  let links: Map<string, Set<string>>;
  let resourceDerivedSourceIds: Set<string>;
  let deps: FoldSourcesServiceDependencies;

  beforeEach(() => {
    sources = new Map();
    credentials = new Map();
    links = new Map();
    resourceDerivedSourceIds = new Set();
    deps = {
      resolveProject: vi.fn(async (value) => {
        if (value === PROJECT_ID || value === "Testing") return PROJECT_ID;
        throw new Error("not found");
      }),
      listProjects: vi.fn(async () => [{ id: PROJECT_ID, name: "Testing" }]),
      listAgentProjectIds: vi.fn(async (agentId) => agentId === "main" ? [PROJECT_ID] : []),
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
      hasCredential: vi.fn(async (id) => credentials.has(id)),
      listCredentialSourceIds: vi.fn(async (ids) =>
        new Set(ids.filter((id) => credentials.has(id)))),
      readCredential: vi.fn(async (id) => credentials.get(id) ?? null),
      setCredential: vi.fn(async (id, key) => {
        credentials.set(id, key);
      }),
      deleteCredential: vi.fn(async (id) => {
        credentials.delete(id);
      }),
      getFoldProject: vi.fn(async (_url, _key, id) => ({
        id,
        slug: "customer-handbook",
        name: "Customer handbook",
        provider: "github",
        root_path: "/srv/customer-handbook",
        memory_count: 10,
        include: ["**/*"],
        exclude: [],
        created_at: "2026-07-16T00:00:00.000Z",
        updated_at: "2026-07-16T00:00:00.000Z",
      })),
      emitUpdated: vi.fn(async () => undefined),
    };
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

  it("creates, links and lists a manual source without returning its API key", async () => {
    const service = createFoldSourcesService(deps);
    const created = await service.create(
      {
        project: PROJECT_ID,
        displayName: "Customer handbook",
        endpointUrl: "https://fold.example.com/",
        foldProjectId: FOLD_PROJECT_ID,
        apiKey: "secret-fold-key", // secret-scan-ok: synthetic test fixture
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
    expect(JSON.stringify(created)).not.toContain("secret-fold-key");
    const listed = await service.list({ project: PROJECT_ID }, { actor: "ui" });
    expect(listed.items).toEqual([created.source]);
    expect(deps.getFoldProject).toHaveBeenCalledWith(
      "https://fold.example.com",
      "secret-fold-key",
      FOLD_PROJECT_ID,
    );
  });

  it("updates display metadata without asking Fold or replacing the stored key", async () => {
    const service = createFoldSourcesService(deps);
    const created = await service.create(
      {
        project: PROJECT_ID,
        displayName: "Old name",
        endpointUrl: "https://fold.example.com",
        foldProjectId: FOLD_PROJECT_ID,
        apiKey: "secret-fold-key", // secret-scan-ok: synthetic test fixture
      },
      { actor: "ui" },
    );
    vi.mocked(deps.getFoldProject).mockClear();
    vi.mocked(deps.setCredential).mockClear();

    const updated = await service.update(
      { project: PROJECT_ID, id: created.source.id, displayName: "New name" },
      { actor: "ui" },
    );

    expect(updated.source.displayName).toBe("New name");
    expect(deps.getFoldProject).not.toHaveBeenCalled();
    expect(deps.setCredential).not.toHaveBeenCalled();
    expect(credentials.get(created.source.id)).toBe("secret-fold-key");
  });

  it("requires exact confirmation and removes every project link before deletion", async () => {
    const service = createFoldSourcesService(deps);
    const created = await service.create(
      {
        project: PROJECT_ID,
        displayName: "Customer handbook",
        endpointUrl: "https://fold.example.com",
        foldProjectId: FOLD_PROJECT_ID,
        apiKey: "secret-fold-key", // secret-scan-ok: synthetic test fixture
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
    expect(credentials.has(created.source.id)).toBe(false);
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
    expect(deps.getFoldProject).toHaveBeenCalledWith(
      "http://localhost:3000",
      "",
      FOLD_PROJECT_ID,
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
        apiKey: "saved-key",
      },
      { actor: "ui" },
    );
    vi.mocked(deps.getFoldProject).mockClear();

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
    expect(deps.getFoldProject).toHaveBeenCalledWith(
      "https://fold.example.com",
      "saved-key",
      FOLD_PROJECT_ID,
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
      expect.objectContaining<FoldSourcesError>({ code: "project_access_denied" }),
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
    credentials.set("source-b", "secret");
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
    expect(deps.getFoldProject).not.toHaveBeenCalled();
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
