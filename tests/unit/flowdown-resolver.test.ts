/**
 * Unit tests for the Flowdown flow resolver.
 *
 * Resolver is workspace-local only in v1: it reads `.flow.md` files
 * from `<workspaceLocalPath>/flows/` and exposes flow names, relative
 * paths, and optional absolute paths (for tests only). These tests use
 * a temp directory as the workspace root.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { resolveFlow, invalidateWorkspaceIndex } from "../../flowdown/lib/resolver.js";

const WORKSPACE_ID = "ws_resolver_test";

let tmpRoot: string;
let flowsDir: string;

beforeEach(() => {
  tmpRoot = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flowdown-resolver-"));
  flowsDir = nodePath.join(tmpRoot, "flows");
  nodeFs.mkdirSync(flowsDir, { recursive: true });
  invalidateWorkspaceIndex(WORKSPACE_ID);
});

afterEach(() => {
  invalidateWorkspaceIndex(WORKSPACE_ID);
  try {
    nodeFs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function writeFlow(relative: string, body: string): string {
  const full = nodePath.join(flowsDir, relative);
  nodeFs.mkdirSync(nodePath.dirname(full), { recursive: true });
  nodeFs.writeFileSync(full, body, "utf-8");
  return full;
}

const MINIMAL_FLOW = `# Flow: minimal

## Trigger
Manual.

## Steps

### One
Do the thing.
`;

describe("resolveFlow -- by flow name", () => {
  it("finds a flat .flow.md by its declared name", () => {
    writeFlow("minimal.flow.md", MINIMAL_FLOW);

    const entry = resolveFlow("minimal", {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });

    expect(entry).not.toBeNull();
    expect(entry!.name).toBe("minimal");
    expect(entry!.workspaceId).toBe(WORKSPACE_ID);
    expect(entry!.path).toContain("minimal.flow.md");
  });

  it("finds a nested flow via its declared name", () => {
    writeFlow(
      "subdir/nested.flow.md",
      MINIMAL_FLOW.replace("# Flow: minimal", "# Flow: nested-one"),
    );

    const entry = resolveFlow("nested-one", {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });

    expect(entry).not.toBeNull();
    expect(entry!.name).toBe("nested-one");
    expect(entry!.path).toContain(nodePath.join("subdir", "nested.flow.md"));
  });

  it("returns null for an unknown name", () => {
    writeFlow("minimal.flow.md", MINIMAL_FLOW);

    const entry = resolveFlow("nope", {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });

    expect(entry).toBeNull();
  });
});

describe("resolveFlow -- by workspace-relative path", () => {
  it("resolves a workspace-relative path with explicit extension", () => {
    writeFlow("minimal.flow.md", MINIMAL_FLOW);

    const entry = resolveFlow("minimal.flow.md", {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });

    expect(entry).not.toBeNull();
    expect(entry!.path).toContain("minimal.flow.md");
  });

  it("resolves a subdirectory path", () => {
    writeFlow(
      "nested/target.flow.md",
      MINIMAL_FLOW.replace("# Flow: minimal", "# Flow: target"),
    );

    const entry = resolveFlow("nested/target.flow.md", {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });

    expect(entry).not.toBeNull();
    expect(entry!.name).toBe("target");
  });

  it("returns null if the path does not exist", () => {
    const entry = resolveFlow("missing/file.flow.md", {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });
    expect(entry).toBeNull();
  });
});

describe("resolveFlow -- absolute paths", () => {
  it("rejects an absolute path when allowAbsolute is false", () => {
    const p = writeFlow("abs.flow.md", MINIMAL_FLOW);

    const entry = resolveFlow(p, {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });
    expect(entry).toBeNull();
  });

  it("accepts an absolute path when allowAbsolute is true", () => {
    const p = writeFlow("abs.flow.md", MINIMAL_FLOW);

    const entry = resolveFlow(p, {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
      allowAbsolute: true,
    });
    expect(entry).not.toBeNull();
    expect(entry!.path).toBe(p);
  });
});
