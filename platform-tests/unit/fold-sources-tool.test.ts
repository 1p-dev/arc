import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FoldSourcesService } from "../../runtime/src/knowledge/fold-sources/service.js";
import { FoldSourcesError } from "../../runtime/src/knowledge/fold-sources/types.js";
import { foldSourcesHandlers } from "../../runtime/src/gateway/server-methods/fold-sources.js";
import { createFoldSourcesTool } from "../../runtime/src/knowledge/fold-sources/tool.js";

// The RPC handlers are core since chunk 23 and reach the service through the
// default wiring, so the injection point is the wiring module, not a
// registrar parameter. The holder is filled per test with the same mocked
// service the tool cases drive directly.
const rpcServiceHolder = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../../runtime/src/knowledge/fold-sources/default-service.js", () => ({
  getFoldSourcesService: () => rpcServiceHolder.current,
}));

const CAPTURED_REF = {
  source: "vault",
  provider: "player-one",
  id: "captured-fold-item",
} as const;

function payload(value: Awaited<ReturnType<ReturnType<typeof createFoldSourcesTool>["execute"]>>) {
  return JSON.parse(value.content[0]?.text ?? "{}") as Record<string, unknown>;
}

describe("fold_sources agent tool", () => {
  let service: FoldSourcesService;

  beforeEach(() => {
    service = {
      list: vi.fn(async () => ({
        project: { id: "project-a", name: "Alpha" },
        items: [],
        total: 0,
        nextCursor: null,
      })),
      create: vi.fn(async () => ({
        // `vi.fn` infers its own return type, so the literal has to say `true`
        // itself: the service's result type admits no other value.
        ok: true as const,
        source: {
          id: "source-a",
          displayName: "Handbook",
          backend: "fold" as const,
          endpointUrl: "https://fold.example.com",
          foldProjectId: "20282ba8-2222-4222-8222-222222222222",
          hasApiKey: true,
          linkedToProject: true,
          linkedProjectCount: 1,
          updatedAt: "2026-07-16T00:00:00.000Z",
        },
      })),
      update: vi.fn(),
      delete: vi.fn(async (input) => ({ ok: true as const, id: input.id })),
    };
  });

  it("defaults to the current project and applies the caller access guard", async () => {
    const tool = createFoldSourcesTool("main", "session-a", service, async () => "project-a");

    const output = await tool.execute("call-a", { action: "list", query: "handbook" });

    expect(payload(output)).toMatchObject({ total: 0 });
    expect(service.list).toHaveBeenCalledWith(
      expect.objectContaining({ project: undefined, query: "handbook" }),
      expect.objectContaining({
        actor: "main",
        callerAgentId: "main",
        currentProjectId: "project-a",
        requireProjectAccess: true,
      }),
    );
  });

  it("passes only a permanent native ref to the service", async () => {
    const tool = createFoldSourcesTool("main", "session-a", service, async () => "project-a");

    const output = await tool.execute("call-a", {
      action: "create",
      display_name: "Handbook",
      endpoint_url: "https://fold.example.com",
      fold_project_id: "20282ba8-2222-4222-8222-222222222222",
      credential_ref: CAPTURED_REF,
    });

    expect(payload(output)).toMatchObject({ ok: true });
    expect(JSON.stringify(output)).not.toContain("fold-secret-value");
    expect(service.create).toHaveBeenCalledWith(
      expect.objectContaining({ credentialRef: CAPTURED_REF, linkToProject: true }),
      expect.any(Object),
    );
  });

  it.each(["raw-fold-secret", "vault:legacy-token"])(
    "rejects a string credential ref without calling the service: %s",
    async (credentialRef) => {
      const tool = createFoldSourcesTool("main", "session-a", service, async () => "project-a");

      const output = await tool.execute("call-a", {
        action: "create",
        display_name: "Handbook",
        endpoint_url: "https://fold.example.com",
        fold_project_id: "20282ba8-2222-4222-8222-222222222222",
        credential_ref: credentialRef,
      });

      expect(payload(output)).toMatchObject({ error: "invalid_credential_ref" });
      expect(service.create).not.toHaveBeenCalled();
    },
  );

  it("rejects the legacy api_key_token field without consuming it", async () => {
    const tool = createFoldSourcesTool("main", "session-a", service, async () => "project-a");

    const output = await tool.execute("call-a", {
      action: "create",
      display_name: "Handbook",
      endpoint_url: "https://fold.example.com",
      fold_project_id: "20282ba8-2222-4222-8222-222222222222",
      api_key_token: "vault:legacy-token",
    });

    expect(payload(output)).toMatchObject({ error: "raw_credential_rejected" });
    expect(service.create).not.toHaveBeenCalled();
  });

  it("preserves the resource-derived rejection for agent mutations", async () => {
    vi.mocked(service.update).mockRejectedValueOnce(
      new FoldSourcesError(
        "resource_source_derived",
        "This Fold project belongs to a Memory Space or Workspace.",
      ),
    );
    const tool = createFoldSourcesTool("main", "session-a", service, async () => "project-a");

    const output = await tool.execute("call-a", {
      action: "update",
      id: "fold:memory",
      display_name: "Changed",
    });

    expect(payload(output)).toMatchObject({
      ok: false,
      error: "resource_source_derived",
    });
    expect(output.isError).toBe(true);
  });

  it("explains the custom-source boundary without blocking explicit registration", () => {
    const tool = createFoldSourcesTool("main", "session-a", service, async () => "project-a");

    expect(tool.description).toContain("Lists exclude discovered catalogue sources");
    expect(tool.description).toContain("explicit create may register");
    expect(tool.description).toContain("resource-derived sources");
    expect(tool.description).toContain("permanent native credential_ref");
    // The key goes to endpoint_url, so the agent is told which keys it may send there.
    expect(tool.description).toContain("typed for this source in a form card's secret field");
    // A project on this instance's own Fold needs no capture at all, which is
    // the half of the boundary the description now has to carry.
    expect(tool.description).toContain(
      "A Fold endpoint this instance registers opens with the instance's own credential",
    );
    expect(tool.parameters.properties.fold_project_id.description).toContain(
      "its slug is accepted and stored as the UUID it resolves to",
    );
  });

  it("serves read and mutation RPCs without exposing service errors", async () => {
    rpcServiceHolder.current = service;
    vi.mocked(service.list).mockRejectedValueOnce(
      new FoldSourcesError("project_not_found", "The project was not found."),
    );
    vi.mocked(service.create).mockRejectedValueOnce(
      new FoldSourcesError(
        "resource_source_derived",
        "This Fold project belongs to a Memory Space or Workspace.",
      ),
    );

    expect(Object.keys(foldSourcesHandlers)).toEqual([
      "fold_sources.list",
      "fold_sources.create",
      "fold_sources.update",
      "fold_sources.delete",
    ]);
    let response: { ok: boolean; payload: unknown } | undefined;
    await foldSourcesHandlers["fold_sources.list"]?.({
      params: { project: "missing" },
      respond(ok: boolean, payload: unknown) {
        response = { ok, payload };
      },
    } as any);
    expect(response).toEqual({
      ok: false,
      payload: {
        error: "project_not_found",
        message: "The project was not found.",
      },
    });
    await foldSourcesHandlers["fold_sources.create"]?.({
      params: { project: "project-a" },
      respond(ok: boolean, payload: unknown) {
        response = { ok, payload };
      },
    } as any);
    expect(response).toEqual({
      ok: false,
      payload: {
        error: "resource_source_derived",
        message: "This Fold project belongs to a Memory Space or Workspace.",
      },
    });
  });
});
