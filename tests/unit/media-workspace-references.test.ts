import { describe, expect, it, vi } from "vitest";
import { resolveManagedEasyTmpDir } from "easy/plugin-sdk/infra-runtime";

import {
  parseWorkspaceMediaReference,
  registerMediaWorkspaceReferenceHooks,
  rewriteMediaWorkspaceReferences,
  type WorkspaceMediaReferenceDeps,
} from "../../plugin/src/media-workspace-references.js";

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
    stage: vi.fn(async (file) => `/tmp/easy/staged-${++sequence}-${file.fileName}`),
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
      image: "/tmp/easy/staged-1-cover.png",
      images: ["https://example.com/reference.png", "/tmp/easy/staged-2-page-2.png"],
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
    expect(deps.remove).toHaveBeenCalledWith("/tmp/easy/staged-1-first.png");
  });

  // Issue #423: this remedy hardcoded "/tmp/easy/managed/<job>", a path that is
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
    expect(blocked.errorContext.remedy).toContain(resolveManagedEasyTmpDir());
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
    expect(adjusted?.params.pdf).toBe("/tmp/easy/staged-1-report.pdf");

    await after?.({ toolName: "pdf", params: adjusted.params });
    expect(deps.remove).toHaveBeenCalledWith("/tmp/easy/staged-1-report.pdf");
  });
});
