import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { registerMemorySystem } from "../../runtime/src/knowledge/memory-systems.js";
import {
  getGlobalMemoryAccess,
  listGlobalMemoryAccesses,
  removeProjectMemoryAccess,
  setGlobalMemoryAccess,
  setProjectMemoryAccess,
} from "../../runtime/src/memory-space-registry/attach.js";
import { createProject } from "player-one/plugin-sdk/projects";

/**
 * The Memory link POLICY layer, pinned before it moves to the runtime.
 *
 * The connection store underneath it (projects/memory-connections.ts) has its
 * own suite. This module is the policy on top, and it is the only place two
 * rules are enforced: an agent's PRIMARY Memory Space cannot be scoped
 * separately, and a GLOBAL link at manage needs explicit confirmation because
 * every agent on the instance can then contribute to it. Neither rule was
 * pinned anywhere, and three of the five exports were not named by any test.
 */
let directory: string;

function seedContractFiles(systemRoot: string): void {
  fs.mkdirSync(path.join(systemRoot, "system"), { recursive: true });
  fs.mkdirSync(path.join(systemRoot, "memory", "inbox"), { recursive: true });
  fs.writeFileSync(path.join(systemRoot, "README.md"), "# Test system\n\nPurpose line.\n");
  fs.writeFileSync(path.join(systemRoot, "READ.md"), "read\n");
  fs.writeFileSync(path.join(systemRoot, "WRITE.md"), "write\n");
  fs.writeFileSync(
    path.join(systemRoot, "system", "access.json"),
    JSON.stringify({ audience: "internal", owners: ["main"], agents: { "*": { r: true, w: true, s: true } } }),
  );
}

function registerSpace(slug: string): void {
  const root = path.join(directory, "ws", "memories", slug);
  seedContractFiles(root);
  registerMemorySystem({ slug, workspace_path: path.join(directory, "ws"), system_root: root });
}

/** Make a registered space an agent's PRIMARY one: both columns are required. */
function makeAgentPrimary(slug: string, agentId: string): void {
  getDb()
    .prepare("UPDATE memory_systems SET space_kind = 'agent', owner_agent_id = ? WHERE slug = ?")
    .run(agentId, slug);
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(tmpdir(), "memory-access-policy-"));
  setPlayerOneDbPathForTests(path.join(directory, "1p.db"));
  setDbPathForTests(path.join(directory, "orchestration.db"));
  registerSpace("shared-kb");
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("a global Memory link", () => {
  it("is absent until it is set, and reads back as use", () => {
    expect(getGlobalMemoryAccess("shared-kb")).toEqual({ enabled: false, linkPolicy: "use" });
  });

  it("round trips at use", () => {
    expect(setGlobalMemoryAccess({ memoryId: "shared-kb", enabled: true }))
      .toEqual({ enabled: true, linkPolicy: "use" });
    expect(getGlobalMemoryAccess("shared-kb")).toEqual({ enabled: true, linkPolicy: "use" });
  });

  it("refuses manage without explicit confirmation, and writes NOTHING when it does", () => {
    expect(() =>
      setGlobalMemoryAccess({ memoryId: "shared-kb", enabled: true, linkPolicy: "manage" }),
    ).toThrow(
      expect.objectContaining({
        code: "global_write_confirmation_required",
        message: expect.stringContaining("confirmGlobalWrite: true"),
      }),
    );
    expect(getGlobalMemoryAccess("shared-kb")).toEqual({ enabled: false, linkPolicy: "use" });

    // Control for the assertion above: the same fixture accepts the same call
    // WITH the confirmation, so "nothing was written" is the refusal and not a
    // store that was never writable here in the first place.
    expect(
      setGlobalMemoryAccess({
        memoryId: "shared-kb",
        enabled: true,
        linkPolicy: "manage",
        confirmGlobalWrite: true,
      }),
    ).toEqual({ enabled: true, linkPolicy: "manage" });
    expect(getGlobalMemoryAccess("shared-kb")).toEqual({ enabled: true, linkPolicy: "manage" });
  });

  it("needs no confirmation to be REMOVED, and comes back as use", () => {
    setGlobalMemoryAccess({
      memoryId: "shared-kb", enabled: true, linkPolicy: "manage", confirmGlobalWrite: true,
    });
    expect(setGlobalMemoryAccess({ memoryId: "shared-kb", enabled: false }))
      .toEqual({ enabled: false, linkPolicy: "use" });
    expect(getGlobalMemoryAccess("shared-kb")).toEqual({ enabled: false, linkPolicy: "use" });
  });

  it("rejects a policy that is neither use nor manage", () => {
    expect(() =>
      setGlobalMemoryAccess({
        memoryId: "shared-kb",
        enabled: true,
        linkPolicy: "admin" as unknown as "use",
      }),
    ).toThrow(expect.objectContaining({ code: "memory_access_invalid", message: expect.stringContaining('"admin"') }));
  });

  it("lists only the spaces that have one, with their policy", () => {
    registerSpace("second-kb");
    registerSpace("third-kb");
    setGlobalMemoryAccess({ memoryId: "shared-kb", enabled: true });
    setGlobalMemoryAccess({
      memoryId: "second-kb", enabled: true, linkPolicy: "manage", confirmGlobalWrite: true,
    });

    // Keyed by each space's registry id, its memory_id: the id every link names it by.
    const idOf = (slug: string) =>
      (getDb().prepare("SELECT memory_id FROM memory_systems WHERE slug = ?").get(slug) as { memory_id: string })
        .memory_id;
    const listed = listGlobalMemoryAccesses();
    expect([...listed.keys()].sort()).toEqual([idOf("second-kb"), idOf("shared-kb")].sort());
    expect(listed.get(idOf("shared-kb"))).toEqual({ enabled: true, linkPolicy: "use" });
    expect(listed.get(idOf("second-kb"))).toEqual({ enabled: true, linkPolicy: "manage" });
    // A space with no link is absent from the map rather than present as false.
    expect(listed.has(idOf("third-kb"))).toBe(false);
  });
});

describe("a project Memory link", () => {
  it("round trips, and removing it reports whether there was one", () => {
    const project = createProject({ name: "Scoped" });
    setProjectMemoryAccess({ projectId: project.id, memoryId: "shared-kb", linkPolicy: "manage" });
    expect(removeProjectMemoryAccess(project.id, "shared-kb")).toBe(true);
    // Idempotent: a second remove is not an error, it is just false.
    expect(removeProjectMemoryAccess(project.id, "shared-kb")).toBe(false);
  });
});

describe("an agent's primary Memory Space is not scopable", () => {
  beforeEach(() => {
    registerSpace("agent-primary");
    makeAgentPrimary("agent-primary", "worker-a");
  });

  it("refuses every entry point, so there is no way round it", () => {
    const project = createProject({ name: "Scoped" });
    const refusal = expect.objectContaining({
      code: "memory_space_follows_agent",
      message: expect.stringContaining("Attach the agent instead"),
    });

    expect(() => getGlobalMemoryAccess("agent-primary")).toThrow(refusal);
    expect(() => setGlobalMemoryAccess({ memoryId: "agent-primary", enabled: true })).toThrow(refusal);
    expect(() =>
      setProjectMemoryAccess({ projectId: project.id, memoryId: "agent-primary", linkPolicy: "use" }),
    ).toThrow(refusal);
    expect(() => removeProjectMemoryAccess(project.id, "agent-primary")).toThrow(refusal);

    // Control: the shared space in the same fixture accepts all of them, so
    // the refusals above are the space's KIND and not a broken fixture.
    expect(() => getGlobalMemoryAccess("shared-kb")).not.toThrow();
    expect(() =>
      setProjectMemoryAccess({ projectId: project.id, memoryId: "shared-kb", linkPolicy: "use" }),
    ).not.toThrow();
  });

  it("refuses a space that does not exist at all, and says so differently", () => {
    // A different code on purpose: "not found" is a caller mistake, while
    // "follows its agent" is a rule about a space that does exist.
    expect(() => getGlobalMemoryAccess("no-such-space")).toThrow(
      expect.objectContaining({ code: "memory_space_not_found", message: expect.stringContaining('"no-such-space"') }),
    );
  });
});
