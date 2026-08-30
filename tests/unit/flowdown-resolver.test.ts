/**
 * Unit tests for the Flowdown flow resolver.
 *
 * V2 layout: every flow is a directory `flows/<name>/` containing a
 * `FLOW.md` file. The directory name is the canonical flow name.
 * Flat `.flow.md` files are not supported.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { resolveFlow, invalidateWorkspaceIndex } from "../../easyclaw/src/flowdown/lib/resolver.js";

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

/**
 * Create `flows/<flowName>/FLOW.md` under the workspace with `body`.
 * Returns the absolute path to the FLOW.md file.
 */
function writeFlow(flowName: string, body: string, baseDir = flowsDir): string {
  const dir = nodePath.join(baseDir, flowName);
  nodeFs.mkdirSync(dir, { recursive: true });
  const file = nodePath.join(dir, "FLOW.md");
  nodeFs.writeFileSync(file, body, "utf-8");
  return file;
}

const MINIMAL_FLOW = `# Flow: minimal

## Trigger
Manual.

## Steps

### One
Do the thing.
`;

describe("resolveFlow -- by flow name", () => {
  it("finds a flow by its declared name (directory layout)", () => {
    writeFlow("minimal", MINIMAL_FLOW);

    const entry = resolveFlow("minimal", {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });

    expect(entry).not.toBeNull();
    expect(entry!.name).toBe("minimal");
    expect(entry!.workspaceId).toBe(WORKSPACE_ID);
    expect(entry!.path).toContain(nodePath.join("minimal", "FLOW.md"));
    expect(entry!.dir).toContain(nodePath.join("flows", "minimal"));
  });

  it("finds a nested flow via its declared name", () => {
    // Sub-organising flows into sub-folders of flows/ still works; the
    // resolver walks recursively until it finds a FLOW.md.
    const subdir = nodePath.join(flowsDir, "subdir");
    nodeFs.mkdirSync(subdir, { recursive: true });
    writeFlow(
      "nested-one",
      MINIMAL_FLOW.replace("# Flow: minimal", "# Flow: nested-one"),
      subdir,
    );

    const entry = resolveFlow("nested-one", {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });

    expect(entry).not.toBeNull();
    expect(entry!.name).toBe("nested-one");
    expect(entry!.path).toContain(nodePath.join("subdir", "nested-one", "FLOW.md"));
  });

  it("returns null for an unknown name", () => {
    writeFlow("minimal", MINIMAL_FLOW);

    const entry = resolveFlow("nope", {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });

    expect(entry).toBeNull();
  });
});

describe("resolveFlow -- by workspace-relative path", () => {
  it("resolves a workspace-relative path pointing at a flow directory", () => {
    writeFlow("minimal", MINIMAL_FLOW);

    const entry = resolveFlow("flows/minimal", {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });

    expect(entry).not.toBeNull();
    expect(entry!.path).toContain("FLOW.md");
  });

  it("resolves a workspace-relative path pointing at FLOW.md directly", () => {
    writeFlow("minimal", MINIMAL_FLOW);

    const entry = resolveFlow("flows/minimal/FLOW.md", {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });

    expect(entry).not.toBeNull();
    expect(entry!.path).toContain("FLOW.md");
  });

  it("resolves a short-hand path under flows/ via the fallback", () => {
    const subdir = nodePath.join(flowsDir, "subdir");
    nodeFs.mkdirSync(subdir, { recursive: true });
    writeFlow("nested", MINIMAL_FLOW, subdir);

    const entry = resolveFlow("subdir/nested", {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });

    expect(entry).not.toBeNull();
    expect(entry!.path).toContain(nodePath.join("flows", "subdir", "nested", "FLOW.md"));
  });

  it("returns null if the path does not exist", () => {
    const entry = resolveFlow("missing/file", {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });
    expect(entry).toBeNull();
  });
});

describe("resolveFlow -- absolute paths", () => {
  it("accepts an absolute path to a flow directory", () => {
    const p = writeFlow("abs", MINIMAL_FLOW);
    const dir = nodePath.dirname(p);

    const entry = resolveFlow(dir, {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });
    expect(entry).not.toBeNull();
    expect(entry!.path).toBe(p);
  });

  it("accepts an absolute path to FLOW.md", () => {
    const p = writeFlow("abs2", MINIMAL_FLOW);

    const entry = resolveFlow(p, {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });
    expect(entry).not.toBeNull();
    expect(entry!.path).toBe(p);
  });

  it("accepts an absolute path outside the workspace", () => {
    const outside = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flowdown-outside-"));
    try {
      const dir = nodePath.join(outside, "elsewhere");
      nodeFs.mkdirSync(dir, { recursive: true });
      const p = nodePath.join(dir, "FLOW.md");
      nodeFs.writeFileSync(p, MINIMAL_FLOW, "utf-8");

      const entry = resolveFlow(p, {
        workspaceLocalPath: tmpRoot,
        workspaceId: WORKSPACE_ID,
      });
      expect(entry).not.toBeNull();
      expect(entry!.path).toBe(p);
    } finally {
      nodeFs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("returns null for an absolute path that does not exist", () => {
    const entry = resolveFlow(
      nodePath.join(tmpRoot, "does-not-exist"),
      {
        workspaceLocalPath: tmpRoot,
        workspaceId: WORKSPACE_ID,
      },
    );
    expect(entry).toBeNull();
  });
});

describe("resolveFlow -- workspace-relative paths outside flows/", () => {
  it("resolves a flow directory that lives outside flows/", () => {
    // A flow directory in planning/examples/ should still be directly
    // runnable by path without needing to live under flows/.
    const dir = nodePath.join(tmpRoot, "planning", "examples", "urgent");
    nodeFs.mkdirSync(dir, { recursive: true });
    const p = nodePath.join(dir, "FLOW.md");
    nodeFs.writeFileSync(
      p,
      MINIMAL_FLOW.replace("# Flow: minimal", "# Flow: urgent"),
      "utf-8",
    );

    const entry = resolveFlow("planning/examples/urgent", {
      workspaceLocalPath: tmpRoot,
      workspaceId: WORKSPACE_ID,
    });

    expect(entry).not.toBeNull();
    expect(entry!.name).toBe("urgent");
    expect(entry!.path).toBe(p);
  });

  it("refuses a workspace-relative path that escapes the workspace via ..", () => {
    const outside = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flowdown-escape-"));
    try {
      const dir = nodePath.join(outside, "escape");
      nodeFs.mkdirSync(dir, { recursive: true });
      const p = nodePath.join(dir, "FLOW.md");
      nodeFs.writeFileSync(p, MINIMAL_FLOW, "utf-8");

      const rel = nodePath.relative(tmpRoot, dir).replace(/\\/g, "/");
      const entry = resolveFlow(rel, {
        workspaceLocalPath: tmpRoot,
        workspaceId: WORKSPACE_ID,
      });
      expect(entry).toBeNull();
    } finally {
      nodeFs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
