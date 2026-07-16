import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FoldSourcesService } from "../../plugin/src/fold-sources/service.js";
import { FoldSourcesError } from "../../plugin/src/fold-sources/types.js";
import { registerFoldSourcesRpcs } from "../../plugin/src/rpc/fold-sources.js";
import { createFoldSourcesTool } from "../../plugin/src/tools/fold-sources.js";
import { vaultClear, vaultStore } from "../../plugin/src/vault.js";

function payload(value: Awaited<ReturnType<ReturnType<typeof createFoldSourcesTool>["execute"]>>) {
  return JSON.parse(value.content[0]?.text ?? "{}") as Record<string, unknown>;
}

describe("fold_sources agent tool", () => {
  let service: FoldSourcesService;

  beforeEach(() => {
    vaultClear();
    service = {
      list: vi.fn(async () => ({
        project: { id: "project-a", name: "Alpha" },
        items: [],
        total: 0,
        nextCursor: null,
      })),
      create: vi.fn(async () => ({
        ok: true,
        source: {
          id: "source-a",
          displayName: "Handbook",
          endpointUrl: "https://fold.example.com",
          foldProjectId: "20282ba8-2222-4222-8222-222222222222",
          hasApiKey: true,
          linkedToProject: true,
          linkedProjectCount: 1,
          updatedAt: "2026-07-16T00:00:00.000Z",
        },
      })),
      update: vi.fn(),
      delete: vi.fn(async (input) => ({ ok: true, id: input.id })),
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

  it("accepts a one-use vault token without returning the API key", async () => {
    const token = vaultStore("fold-secret");
    const tool = createFoldSourcesTool("main", "session-a", service, async () => "project-a");

    const output = await tool.execute("call-a", {
      action: "create",
      display_name: "Handbook",
      endpoint_url: "https://fold.example.com",
      fold_project_id: "20282ba8-2222-4222-8222-222222222222",
      api_key_token: token,
    });

    expect(payload(output)).toMatchObject({ ok: true });
    expect(JSON.stringify(output)).not.toContain("fold-secret");
    expect(service.create).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: "fold-secret", linkToProject: true }),
      expect.any(Object),
    );

    const second = await tool.execute("call-b", {
      action: "create",
      display_name: "Handbook",
      endpoint_url: "https://fold.example.com",
      fold_project_id: "20282ba8-2222-4222-8222-222222222222",
      api_key_token: token,
    });
    expect(payload(second)).toMatchObject({ error: "secret_token_expired" });
  });

  it("rejects raw API keys in agent tool arguments", async () => {
    const tool = createFoldSourcesTool("main", "session-a", service, async () => "project-a");

    const output = await tool.execute("call-a", {
      action: "create",
      display_name: "Handbook",
      endpoint_url: "https://fold.example.com",
      fold_project_id: "20282ba8-2222-4222-8222-222222222222",
      api_key_token: "raw-secret",
    });

    expect(payload(output)).toMatchObject({ error: "secret_token_required" });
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
  });

  it("registers read and mutation RPCs without exposing service errors", async () => {
    const handlers = new Map<string, (input: any) => Promise<void>>();
    vi.mocked(service.list).mockRejectedValueOnce(
      new FoldSourcesError("project_not_found", "The project was not found."),
    );
    vi.mocked(service.create).mockRejectedValueOnce(
      new FoldSourcesError(
        "resource_source_derived",
        "This Fold project belongs to a Memory Space or Workspace.",
      ),
    );
    registerFoldSourcesRpcs({
      registerGatewayMethod(name: string, handler: (input: any) => Promise<void>) {
        handlers.set(name, handler);
      },
    } as any, service);

    expect([...handlers.keys()]).toEqual([
      "fold_sources.list",
      "fold_sources.create",
      "fold_sources.update",
      "fold_sources.delete",
    ]);
    let response: { ok: boolean; payload: unknown } | undefined;
    await handlers.get("fold_sources.list")?.({
      params: { project: "missing" },
      respond(ok: boolean, payload: unknown) {
        response = { ok, payload };
      },
    });
    expect(response).toEqual({
      ok: false,
      payload: {
        error: "project_not_found",
        message: "The project was not found.",
      },
    });
    await handlers.get("fold_sources.create")?.({
      params: { project: "project-a" },
      respond(ok: boolean, payload: unknown) {
        response = { ok, payload };
      },
    });
    expect(response).toEqual({
      ok: false,
      payload: {
        error: "resource_source_derived",
        message: "This Fold project belongs to a Memory Space or Workspace.",
      },
    });
  });
});
