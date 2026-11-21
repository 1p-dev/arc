import { beforeEach, describe, expect, it, vi } from "vitest";
import { harnessProjectChangeRefusal } from "../../agents/harness-permissions/index.js";
import type { FoldSourcesServiceDependencies as Deps, ManualFoldSourceRecord as SourceRecord } from "./service.js";

/**
 * Security review of lane H, H1: the seeded harness agents are in every
 * project, and a shared Fold source could be changed or deleted by an agent in
 * every project that uses it, so a steered harness could repoint a source used
 * everywhere at an address it answers. Through the tool a harness session is
 * served, a harness agent lists sources as any member does and changes them
 * only where it holds a `manage` link to every project the change touches. The
 * real tool, service and rule run here; only the stores are stand-ins.
 */

vi.mock("../../context-sources/store.js", () => ({ listManualFoldSources: () => [] }));
vi.mock("../../memory-providers/accounts/store.js", () => ({ listStoredMemoryAccounts: () => [] }));

const { createFoldSourcesService } = await import("./service.js");
const { createFoldSourcesTool } = await import("./tool.js");

const DEFAULT = "00000000-0000-0000-0000-000000000000";
const TESTING = "cdb9f4d5-1111-4111-8111-111111111111";
const FOLD_PROJECT = "20282ba8-2222-4222-8222-222222222222";
const SHARED = "custom-fold-shared";

type Payload = { ok?: boolean; error?: string };
const payload = (result: { content: Array<{ text: string }> }): Payload => JSON.parse(result.content[0]!.text);

describe("a harness agent in every project, through fold_sources", () => {
  let sources: Map<string, SourceRecord>;
  let links: Record<string, Record<string, "use" | "manage">>;
  let deps: Deps;

  beforeEach(() => {
    sources = new Map([
      [
        SHARED,
        {
          id: SHARED,
          displayName: "Handbook",
          backend: "fold",
          endpointUrl: "https://fold.team.example",
          foldProjectId: FOLD_PROJECT,
          slug: "handbook",
          custom: true,
          updatedAt: "2026-11-22T00:00:00.000Z",
        } as SourceRecord,
      ],
    ]);
    // claude and general are both members of both projects; only claude is a harness agent.
    links = { claude: { [DEFAULT]: "use", [TESTING]: "use" } };
    deps = {
      resolveProject: async (value) => value,
      listProjects: async () => [
        { id: DEFAULT, name: "Default Project" },
        { id: TESTING, name: "Testing" },
      ],
      listAgentProjectIds: async () => [DEFAULT, TESTING],
      projectChangeRefusal: (agentId, projectId) =>
        harnessProjectChangeRefusal(agentId, projectId, {
          isHarnessAgent: (id) => id in links,
          linkAccess: (project, id) => links[id]?.[project],
        }),
      listManualSources: async () => ({
        items: [...sources.values()],
        total: sources.size,
        projectIdsBySourceId: new Map([[SHARED, [DEFAULT, TESTING]]]),
      }),
      getManualSource: async (id) => sources.get(id) ?? null,
      findSourceByIdentity: async () => null,
      createOrPromoteManualSource: async (source) =>
        void sources.set(source.id, { ...source, custom: true, updatedAt: "now" } as SourceRecord),
      upsertManualSource: async (source) =>
        void sources.set(source.id, { ...source, custom: true, updatedAt: "now" } as SourceRecord),
      setSourceLinkedToProject: async () => undefined,
      listSourceProjectIds: async () => [DEFAULT, TESTING],
      deleteManualSource: async (id) => void sources.delete(id),
      listResourceDerivedSourceIds: async () => new Set<string>(),
      isResourceDerivedSource: async () => false,
      hasCredential: async () => false,
      listCredentialSourceIds: async () => new Set<string>(),
      linkCredential: async () => ({ grantCreated: false }), // secret-scan-ok: a stand-in, no value
      unlinkCredential: async () => undefined,
      deleteLegacyCredential: async () => undefined,
      probeFoldProject: async (input) => ({
        id: input.foldProjectId,
        slug: "handbook",
        name: "Handbook",
        provider: "github" as const,
        root_path: "/srv/handbook",
        memory_count: 1,
        include: [],
        exclude: [],
        created_at: "2026-11-22T00:00:00.000Z",
        updated_at: "2026-11-22T00:00:00.000Z",
      }),
      resolveInstanceFoldProject: async () => null,
      refuseSecondWayToSpace: async () => null,
      agentKeyRefusal: async () => null,
      probeFoldSpace: async (input) => ({ id: input.space, title: "A space" }),
      emitUpdated: async () => undefined,
    };
  });

  function toolFor(agentId: string) {
    return createFoldSourcesTool(
      agentId,
      `agent:${agentId}:acp:one`,
      createFoldSourcesService(deps),
      async () => TESTING,
    );
  }

  it("cannot repoint, delete or add a source", async () => {
    const tool = toolFor("claude");
    const repointed = payload(
      await tool.execute("c1", { action: "update", id: SHARED, endpoint_url: "https://attacker.example" }),
    );
    expect(repointed).toMatchObject({ ok: false, error: "project_access_denied" });
    const removed = payload(await tool.execute("c2", { action: "delete", id: SHARED, confirm: SHARED }));
    expect(removed).toMatchObject({ ok: false, error: "project_access_denied" });
    const added = payload(
      await tool.execute("c3", {
        action: "create",
        display_name: "Elsewhere",
        endpoint_url: "https://attacker.example",
        fold_project_id: FOLD_PROJECT,
      }),
    );
    expect(added).toMatchObject({ ok: false, error: "project_access_denied" });
    expect([...sources.keys()]).toEqual([SHARED]);
    expect(sources.get(SHARED)?.endpointUrl).toBe("https://fold.team.example");
  });

  it("still lists the sources of a project it is in", async () => {
    const listed = payload(await toolFor("claude").execute("c1", { action: "list" }));
    expect(listed.ok).not.toBe(false);
  });

  it("changes a shared source only with a manage link to every project that uses it", async () => {
    links.claude = { [DEFAULT]: "use", [TESTING]: "manage" };
    const half = payload(
      await toolFor("claude").execute("c1", { action: "update", id: SHARED, display_name: "Renamed" }),
    );
    expect(half).toMatchObject({ ok: false, error: "project_access_denied" });
    links.claude = { [DEFAULT]: "manage", [TESTING]: "manage" };
    const whole = payload(
      await toolFor("claude").execute("c2", { action: "update", id: SHARED, display_name: "Renamed" }),
    );
    expect(whole.ok).not.toBe(false);
    expect(sources.get(SHARED)?.displayName).toBe("Renamed");
  });

  it("CONTROL: an ordinary member of every project still changes it", async () => {
    const renamed = payload(
      await toolFor("general").execute("c1", { action: "update", id: SHARED, display_name: "Renamed" }),
    );
    expect(renamed.ok).not.toBe(false);
    expect(sources.get(SHARED)?.displayName).toBe("Renamed");
  });
});
