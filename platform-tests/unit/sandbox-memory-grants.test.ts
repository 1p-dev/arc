import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { registerMemorySystem } from "../../runtime/src/knowledge/memory-systems.js";
import { grantedMemorySystems } from "../../runtime/src/knowledge/sandbox-memory-search.js";

/**
 * `grantedMemorySystems` is the fan-out that applies the jail read check to
 * every registered Memory Space. `jailReadAccess` itself is pinned per-shape in
 * sandbox-kb-proxy.test.ts; what was untested is the sweep -- that it applies
 * the check to each row rather than to the first, reports WHICH grant let each
 * one through, and returns nothing at all when the registry cannot be read.
 *
 * The last one matters most: this decides what a jailed agent can see, so a
 * registry error has to mean "nothing" and never "everything".
 */
let directory: string;

/**
 * Every access.json MUST carry a `*` row -- registerMemorySystem refuses one
 * without it. That is exactly why the audience gate matters: a wildcard row is
 * present on every space, so honouring it unconditionally from the jail would
 * expose all of them.
 */
const STAR_DENIED = { "*": { r: false, w: false, s: false } } as const;

function writeSystem(slug: string, access: Record<string, unknown>): string {
  const root = path.join(directory, "ws", "memories", slug);
  fs.mkdirSync(path.join(root, "system"), { recursive: true });
  fs.mkdirSync(path.join(root, "memory", "inbox"), { recursive: true });
  fs.writeFileSync(path.join(root, "README.md"), "# S\n\nPurpose.\n");
  fs.writeFileSync(path.join(root, "READ.md"), "read\n");
  fs.writeFileSync(path.join(root, "WRITE.md"), "write\n");
  fs.writeFileSync(path.join(root, "system", "access.json"), JSON.stringify(access));
  registerMemorySystem({ slug, workspace_path: path.join(directory, "ws"), system_root: root });
  return root;
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(tmpdir(), "sandbox-grants-"));
  setDbPathForTests(path.join(directory, "orchestration.db"));
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("grantedMemorySystems", () => {
  it("sweeps every system and says which grant let each one through", () => {
    writeSystem("owned", { audience: "internal", owners: ["worker-a"], agents: STAR_DENIED });
    writeSystem("named", {
      audience: "internal", owners: ["someone-else"],
      agents: { ...STAR_DENIED, "worker-a": { r: true, w: false, s: true } },
    });
    writeSystem("public-star", {
      audience: "public", owners: ["someone-else"], agents: { "*": { r: true, w: false, s: true } },
    });
    writeSystem("internal-star", {
      audience: "internal", owners: ["someone-else"], agents: { "*": { r: true, w: false, s: true } },
    });
    writeSystem("denied", {
      audience: "internal", owners: ["someone-else"],
      agents: { ...STAR_DENIED, "worker-a": { r: false, w: false, s: false } },
    });

    const granted = grantedMemorySystems("worker-a");
    const bySlug = new Map(granted.map((entry) => [entry.row.slug, entry.via]));

    expect(bySlug.get("owned")).toBe("owner");
    expect(bySlug.get("named")).toBe("named");
    expect(bySlug.get("public-star")).toBe("public_fallback");
    // The internal wildcard is the one that must not leak: internal systems
    // default to `*: r:true` for intra-instance convenience, and honouring
    // that from a customer-facing jail would expose every internal space.
    expect(bySlug.has("internal-star")).toBe(false);
    // An explicit named r:false beats the audience, so a revoked agent stays
    // revoked rather than falling back to a wildcard.
    expect(bySlug.has("denied")).toBe(false);
  });

  it("grants nothing without a caller identity", () => {
    writeSystem("public-star", { audience: "public", owners: [], agents: { "*": { r: true, w: false, s: true } } });
    expect(grantedMemorySystems(undefined)).toEqual([]);
    expect(grantedMemorySystems("")).toEqual([]);
  });

  it("fails CLOSED when the registry cannot be read", async () => {
    writeSystem("owned", { audience: "internal", owners: ["worker-a"], agents: STAR_DENIED });
    // Control first: this agent really does have a grant here.
    expect(grantedMemorySystems("worker-a")).toHaveLength(1);

    const registry = await import("../../runtime/src/knowledge/memory-systems.js");
    vi.spyOn(registry, "listMemorySystems").mockImplementation(() => {
      throw new Error("registry unavailable");
    });

    // A registry error means NOTHING is granted. The alternative -- letting the
    // error propagate into a tool that then falls back to "no filter" -- is how
    // a jail turns into an open door, so the empty answer is deliberate.
    expect(grantedMemorySystems("worker-a")).toEqual([]);
  });
});
