import { describe, expect, it, vi } from "vitest";

/**
 * `publish` asks the structural guard every workspace write tool asks, and
 * the guard THROWS for a path it cannot place: it resolves with the writer's
 * own resolver, which refuses a path that leaves the workspace, and it does
 * not catch what its lookups throw (its JSDoc in `workspaces/tools/shared.ts`).
 * Uncaught here, that throw reached the transfer component as a retryable
 * fault, and nothing said the file was refused.
 *
 * A double of the guard, unlike `transfer-storage.test.ts`, because a real
 * landing never makes it throw today: the access check before it refuses the
 * same paths first. This pins the answer for the day one does.
 */

const doubles = vi.hoisted(() => ({
  structuralPathRefusal: vi.fn(),
  writeWorkspaceFileFromLocalPath: vi.fn(),
}));

vi.mock("./transfer-destination.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveA2aTransferDestination: ({ sessionKey }: { sessionKey: string }) => ({
    rule: "agent",
    workspaceId: "ws-landing",
    actorAgentId: "landing-agent",
    sessionKey,
    folder: "inbox/set",
  }),
}));

vi.mock("../../workspaces/tools/shared.js", () => ({
  resolveAccessibleRef: async () => ({
    workspaceId: "ws-landing",
    workspaceRoot: "/workspaces/landing",
    entitlement: "workspace",
    workspace: { id: "ws-landing", localPath: "/workspaces/landing" },
    ref: { provider: "local", uri: "/workspaces/landing" },
  }),
  structuralPathRefusal: doubles.structuralPathRefusal,
}));

vi.mock("../../workspaces/files.js", () => ({
  writeWorkspaceFileFromLocalPath: doubles.writeWorkspaceFileFromLocalPath,
}));

const { encodeA2aTransferDestination, publishA2aTransferFile } = await import("./transfer-storage.js");

const destination = encodeA2aTransferDestination({
  sessionKey: "agent:landing-agent:a2a:guard",
  setId: "f".repeat(64),
});

describe("a publish whose structural guard throws", () => {
  it.each([new Error("invalid_workspace_path"), new Error("protection lookup unavailable")])(
    "is refused as a permanent destination_unavailable, and nothing is written (%s)",
    async (thrown) => {
      doubles.structuralPathRefusal.mockReset().mockImplementation(() => {
        throw thrown;
      });
      doubles.writeWorkspaceFileFromLocalPath.mockReset();

      const published = await publishA2aTransferFile({
        tempPath: "/staging/partial",
        relativePath: "docs/a.md",
        destination,
      });

      expect(published).toEqual({ ok: false, reason: "destination_unavailable" });
      expect(doubles.writeWorkspaceFileFromLocalPath).not.toHaveBeenCalled();
    },
  );

  it("still publishes when the guard answers that the path is ordinary, the control", async () => {
    doubles.structuralPathRefusal.mockReset().mockReturnValue(null);
    doubles.writeWorkspaceFileFromLocalPath
      .mockReset()
      .mockResolvedValue({ path: "inbox/set/docs/a.md", size: 1, modifiedAt: "2026-10-15T00:00:00.000Z" });

    const published = await publishA2aTransferFile({
      tempPath: "/staging/partial",
      relativePath: "docs/a.md",
      destination,
    });

    expect(published).toEqual({
      publishedRef: JSON.stringify({ workspaceId: "ws-landing", path: "inbox/set/docs/a.md" }),
    });
    expect(doubles.writeWorkspaceFileFromLocalPath).toHaveBeenCalledOnce();
  });
});
