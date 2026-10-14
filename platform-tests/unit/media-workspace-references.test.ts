import { describe, expect, it, vi } from "vitest";
import { resolveManagedPlayerOneTmpDir } from "player-one/plugin-sdk/infra-runtime";

import {
  parseWorkspaceMediaReference,
  registerMediaWorkspaceReferenceHooks,
  rewriteMediaWorkspaceReferences,
  type WorkspaceMediaReferenceDeps,
} from "../../runtime/src/workspaces/media-references.js";

function createDeps(): WorkspaceMediaReferenceDeps {
  let sequence = 0;
  return {
    // A WorkspaceMediaFile is { fileName, sourcePath }: the reader resolves a
    // path for `stage` to copy (media-workspace-references.ts:161, 171), it does
    // not hand back bytes, so the double now answers with the same shape.
    read: vi.fn(async (reference) => ({
      fileName: reference.fileName,
      sourcePath: `/workspaces/project-files/${reference.relativePath}`,
    })),
    stage: vi.fn(async (file) => `/tmp/player-one/staged-${++sequence}-${file.fileName}`),
    remove: vi.fn(async () => {}),
  };
}

describe("workspace media references", () => {
  it("parses a Workspace link without treating preview query data as a file path", () => {
    expect(
      parseWorkspaceMediaReference(
        "workspace://project-files/jobs/2026/Jul/report/page-1.png?preview=wide",
      ),
    ).toEqual({
      workspaceIdOrSlug: "project-files",
      relativePath: "jobs/2026/Jul/report/page-1.png",
      basePath: "jobs/2026/Jul/report",
      fileName: "page-1.png",
    });
  });

  it.each([
    "workspace://project-files/../secret.png",
    "workspace://project-files/%2e%2e%2fsecret.png",
    "workspace://project-files/",
  ])("rejects invalid or traversing link %s", (value) => {
    expect(() => parseWorkspaceMediaReference(value)).toThrow("Invalid workspace media reference");
  });

  it("authorises and stages image references while preserving ordinary URLs", async () => {
    const deps = createDeps();
    const context = {
      agentId: "main",
      sessionKey: "agent:main:project:alpha",
      sessionId: "session-1",
    };
    const result = await rewriteMediaWorkspaceReferences(
      "oc_image",
      {
        image: "workspace://project-files/jobs/report/cover.png",
        images: [
          "https://example.com/reference.png",
          "workspace://project-files/jobs/report/page-2.png",
        ],
        prompt: "Check the layout",
      },
      context,
      deps,
    );

    expect(result.outcome).toBe("ready");
    if (result.outcome !== "ready") return;
    expect(result.params).toMatchObject({
      image: "/tmp/player-one/staged-1-cover.png",
      images: ["https://example.com/reference.png", "/tmp/player-one/staged-2-page-2.png"],
      prompt: "Check the layout",
    });
    expect(deps.read).toHaveBeenNthCalledWith(
      1,
      {
        workspaceIdOrSlug: "project-files",
        relativePath: "jobs/report/cover.png",
        basePath: "jobs/report",
        fileName: "cover.png",
      },
      context,
    );
  });

  it("returns a structured policy error and removes an earlier staged file on denial", async () => {
    const deps = createDeps();
    vi.mocked(deps.read)
      .mockResolvedValueOnce({ fileName: "first.png", sourcePath: "/workspaces/project-files/first.png" })
      .mockRejectedValueOnce(new Error("workspace_not_found_or_inaccessible"));

    const result = await rewriteMediaWorkspaceReferences(
      "image",
      {
        images: ["workspace://project-files/first.png", "workspace://private/second.png"],
      },
      { sessionKey: "agent:main:project:alpha" },
      deps,
    );

    expect(result.outcome).toBe("blocked");
    if (result.outcome !== "blocked") return;
    expect(JSON.parse(result.blockReason)).toMatchObject({
      status: "error",
      code: "workspace_media_access_denied",
      errorContext: { kind: "policy", retriable: false },
    });
    expect(deps.remove).toHaveBeenCalledWith("/tmp/player-one/staged-1-first.png");
  });

  // Issue #423: this remedy hardcoded "/tmp/player-one/managed/<job>", a path that is
  // wrong wherever the temp or state roots differ -- k8s versus bare metal -- and
  // that invited a literal "<job>" segment.
  it("names the resolved scratch root when staging fails", async () => {
    const deps = createDeps();
    vi.mocked(deps.stage).mockRejectedValueOnce(new Error("ENOSPC"));

    const result = await rewriteMediaWorkspaceReferences(
      "image",
      { image: "workspace://project-files/cover.png" },
      { sessionKey: "agent:main:project:alpha" },
      deps,
    );

    expect(result.outcome).toBe("blocked");
    if (result.outcome !== "blocked") return;
    const blocked = JSON.parse(result.blockReason);
    expect(blocked).toMatchObject({
      code: "workspace_media_stage_failed",
      errorContext: { kind: "transient", retriable: true },
    });
    expect(blocked.errorContext.remedy).toContain(resolveManagedPlayerOneTmpDir());
    expect(blocked.errorContext.remedy).not.toContain("<job>");
  });

  it("cleans staged files after the analyser finishes", async () => {
    const deps = createDeps();
    const handlers = new Map<string, Array<(event: any, context?: any) => any>>();
    registerMediaWorkspaceReferenceHooks(
      {
        on(event, handler) {
          handlers.set(event, [...(handlers.get(event) ?? []), handler]);
        },
      },
      deps,
    );
    const before = handlers.get("before_tool_call")?.[0];
    const after = handlers.get("after_tool_call")?.[0];
    expect(before).toBeTypeOf("function");
    expect(after).toBeTypeOf("function");

    const adjusted = await before?.(
      {
        toolName: "pdf",
        params: { pdf: "workspace://project-files/report.pdf" },
      },
      { toolName: "pdf", sessionKey: "agent:main:project:alpha" },
    );
    expect(adjusted?.params.pdf).toBe("/tmp/player-one/staged-1-report.pdf");

    await after?.({ toolName: "pdf", params: adjusted.params });
    expect(deps.remove).toHaveBeenCalledWith("/tmp/player-one/staged-1-report.pdf");
  });

  // --- pins added by plugin-migration chunk 23 before the module moved: the
  // parser's refusals and shape, the pass-through rules, reference dedupe, the
  // multi-field rewrite, and the hook installer's own branches. Run unchanged
  // after the move.

  it("refuses references that could leave the Workspace or name no file", () => {
    for (const value of [
      "workspace://ws/../secret.png",
      "workspace://ws/dir/../../secret.png",
      "workspace://ws/dir\\secret.png",
      "workspace://ws/",
      "workspace://ws",
      "workspace://ws/./secret.png",
      "workspace://ws/a%00b.png",
      "workspace://ws%2Fother/secret.png",
      "http://example.com/secret.png",
      "",
    ]) {
      expect(() => parseWorkspaceMediaReference(value), value).toThrow("Invalid workspace media reference.");
    }
  });

  it("omits basePath for a file at the Workspace root and keeps it for a nested one", () => {
    expect(parseWorkspaceMediaReference("workspace://ws/deck.png")).toEqual({
      workspaceIdOrSlug: "ws",
      relativePath: "deck.png",
      fileName: "deck.png",
    });
    expect(parseWorkspaceMediaReference("  workspace://ws/dir/sub/deck.png?preview=1#frag ")).toEqual({
      workspaceIdOrSlug: "ws",
      relativePath: "dir/sub/deck.png",
      basePath: "dir/sub",
      fileName: "deck.png",
    });
  });

  it("passes a tool it does not know and a media tool with no Workspace link untouched", async () => {
    const deps = createDeps();
    await expect(
      rewriteMediaWorkspaceReferences("web_fetch", { url: "workspace://ws/a.png" }, {}, deps),
    ).resolves.toEqual({ outcome: "pass" });
    await expect(
      rewriteMediaWorkspaceReferences("image", { image: "https://example.com/a.png", images: [] }, {}, deps),
    ).resolves.toEqual({ outcome: "pass" });
    expect(deps.read).not.toHaveBeenCalled();
    expect(deps.stage).not.toHaveBeenCalled();
  });

  it("reads and stages one reference once however many fields carry it", async () => {
    const deps = createDeps();
    const result = await rewriteMediaWorkspaceReferences(
      "pdf",
      { pdf: "workspace://ws/report.pdf", pdfs: ["workspace://ws/report.pdf", "workspace://ws/report.pdf"] },
      {},
      deps,
    );
    expect(result.outcome).toBe("ready");
    if (result.outcome !== "ready") return;
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(deps.stage).toHaveBeenCalledTimes(1);
    expect(result.stagedPaths).toHaveLength(1);
    const staged = result.stagedPaths[0];
    expect(result.params).toEqual({ pdf: staged, pdfs: [staged, staged] });
  });

  it("rewrites the single and the list field together and keeps ordinary values in place", async () => {
    const deps = createDeps();
    const result = await rewriteMediaWorkspaceReferences(
      "oc_image",
      { image: "workspace://ws/a.png", images: ["https://example.com/b.png", "workspace://ws/c.png", 7] },
      {},
      deps,
    );
    expect(result.outcome).toBe("ready");
    if (result.outcome !== "ready") return;
    expect(result.stagedPaths).toHaveLength(2);
    expect(result.params.image).toBe(result.stagedPaths[0]);
    expect(result.params.images).toEqual(["https://example.com/b.png", result.stagedPaths[1], 7]);
  });

  it("blocks an invalid reference before touching the Workspace", async () => {
    const deps = createDeps();
    const result = await rewriteMediaWorkspaceReferences("image", { image: "workspace://ws/../x.png" }, {}, deps);
    expect(result.outcome).toBe("blocked");
    if (result.outcome !== "blocked") return;
    expect(JSON.parse(result.blockReason)).toEqual({
      status: "error",
      code: "workspace_media_reference_invalid",
      error: "Invalid workspace media reference.",
      errorContext: {
        kind: "unsupported",
        remedy: "Use the workspace:// link returned by a Workspace tool.",
        retriable: false,
      },
    });
    expect(deps.read).not.toHaveBeenCalled();
  });

  it("installs hooks that ignore non-object params, block on refusal and only clean what they staged", async () => {
    const deps = createDeps();
    const handlers = new Map<string, (event: any, context?: any) => any>();
    const warn = vi.fn();
    registerMediaWorkspaceReferenceHooks(
      { on: (event, handler) => handlers.set(event, handler), logger: { warn } },
      deps,
    );
    expect([...handlers.keys()].toSorted()).toEqual(["after_tool_call", "before_tool_call"]);
    const before = handlers.get("before_tool_call")!;
    const after = handlers.get("after_tool_call")!;

    expect(await before({ params: "not-an-object" }, { toolName: "image" })).toBeUndefined();
    expect(await before({ params: ["x"] }, { toolName: "image" })).toBeUndefined();

    const blocked = await before({ params: { image: "workspace://ws/../x.png" } }, { toolName: "image" });
    expect(blocked.block).toBe(true);
    expect(JSON.parse(blocked.blockReason).code).toBe("workspace_media_reference_invalid");

    const ready = await before({ params: { image: "workspace://ws/a.png" } }, { toolName: "image" });
    const staged = ready.params.image as string;
    expect(staged).toMatch(/^\/tmp\/player-one\/staged-/);

    // A value the hook never staged is left alone; the staged one is removed once.
    await after({ toolName: "image", params: { image: "/somewhere/else.png" } });
    expect(deps.remove).not.toHaveBeenCalled();
    await after({ toolName: "image", params: { image: staged } });
    expect(deps.remove).toHaveBeenCalledTimes(1);
    expect(deps.remove).toHaveBeenCalledWith(staged);
    await after({ toolName: "image", params: { image: staged } });
    expect(deps.remove).toHaveBeenCalledTimes(1);

    // A failing cleanup is warned about, never thrown.
    const again = await before({ params: { image: "workspace://ws/b.png" } }, { toolName: "image" });
    vi.mocked(deps.remove).mockRejectedValueOnce(new Error("EBUSY"));
    await expect(after({ toolName: "image", params: { image: again.params.image } })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("temp cleanup failed: Error: EBUSY"));
  });
});
