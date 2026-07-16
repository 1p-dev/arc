import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  NO_MEMORY_SYSTEM_SCOPE,
  resolveMemorySystemAccess,
  validateLegacyMemoryAccessUpdate,
  type MemorySystemScopePolicy,
} from "../../plugin/src/memory-system-access.js";
import {
  globalMemorySystemScopePolicies,
  memorySystemScopePoliciesFromConnections,
} from "../../plugin/src/memory-system-access-store.js";
import type { AccessJson } from "../../plugin/src/memory-systems.js";
import type { MemorySystemRow } from "../../plugin/src/memory-systems.js";
import { accessCheck } from "../../plugin/src/tools/save-memory.js";

const access: AccessJson = {
  audience: "internal",
  owners: ["legacy-owner"],
  agents: {
    "*": { r: true, w: true, s: true },
    legacy: { r: true, w: false, s: true },
    writer: { r: false, w: true, s: false },
    denied: { r: false, w: false, s: false },
  },
};

function policy(
  values: Partial<MemorySystemScopePolicy>,
): MemorySystemScopePolicy {
  return { ...NO_MEMORY_SYSTEM_SCOPE, ...values };
}

describe("effective Memory Space access", () => {
  it("keeps the retired per-agent search subscription tool out of the runtime", () => {
    const source = readFileSync(
      new URL("../../plugin/src/tools/memory-system-manage.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toContain("createMemorySystemSearchAccessTool");
    expect(source).not.toContain('name: "memory_system_search_access"');
  });

  it("gives a primary space to its canonical owner without project links", () => {
    expect(resolveMemorySystemAccess({
      agentId: "owner",
      spaceKind: "agent",
      ownerAgentId: "owner",
      access,
      policy: NO_MEMORY_SYSTEM_SCOPE,
    })).toMatchObject({
      read: true,
      write: true,
      search: true,
      primaryOwner: true,
      scope: "primary",
    });
  });

  it("does not make a primary space shared through project or global policy", () => {
    expect(resolveMemorySystemAccess({
      agentId: "other",
      spaceKind: "agent",
      ownerAgentId: "owner",
      access,
      policy: policy({
        projectLinked: true,
        projectWrite: true,
        global: true,
        globalWrite: true,
      }),
    })).toMatchObject({ read: false, write: false, search: false, scope: "none" });
  });

  it("grants every project agent read and search, with write from the edge", () => {
    expect(resolveMemorySystemAccess({
      agentId: "project-agent",
      spaceKind: "shared",
      ownerAgentId: null,
      access,
      policy: policy({ projectLinked: true }),
    })).toMatchObject({ read: true, write: false, search: true, scope: "project" });

    expect(resolveMemorySystemAccess({
      agentId: "project-agent",
      spaceKind: "shared",
      ownerAgentId: null,
      access,
      policy: policy({ projectLinked: true, projectWrite: true }),
    }).write).toBe(true);
  });

  it("grants global shared read and search, with optional global write", () => {
    expect(resolveMemorySystemAccess({
      agentId: "any-agent",
      spaceKind: "shared",
      ownerAgentId: null,
      access,
      policy: policy({ global: true }),
    })).toMatchObject({ read: true, write: false, search: true, scope: "global" });

    expect(resolveMemorySystemAccess({
      agentId: "any-agent",
      spaceKind: "shared",
      ownerAgentId: null,
      access,
      policy: policy({ global: true, globalWrite: true }),
    }).write).toBe(true);
  });

  it("preserves named legacy grants additively on shared and primary spaces", () => {
    for (const spaceKind of ["shared", "agent"] as const) {
      expect(resolveMemorySystemAccess({
        agentId: "legacy",
        spaceKind,
        ownerAgentId: spaceKind === "agent" ? "owner" : null,
        access,
        policy: NO_MEMORY_SYSTEM_SCOPE,
      })).toMatchObject({
        read: true,
        write: false,
        search: true,
        legacyNamedOverlay: true,
        scope: "legacy",
      });
      expect(resolveMemorySystemAccess({
        agentId: "writer",
        spaceKind,
        ownerAgentId: spaceKind === "agent" ? "owner" : null,
        access,
        policy: NO_MEMORY_SYSTEM_SCOPE,
      })).toMatchObject({ read: false, write: true, search: false });
    }
  });

  it("preserves shared legacy owners as read/search overlays without write", () => {
    expect(resolveMemorySystemAccess({
      agentId: "legacy-owner",
      spaceKind: "shared",
      ownerAgentId: null,
      access,
      policy: NO_MEMORY_SYSTEM_SCOPE,
    })).toMatchObject({
      read: true,
      write: false,
      search: true,
      legacyOwnerOverlay: true,
      scope: "legacy",
    });
  });

  it("does not treat wildcard or false named rows as scope", () => {
    expect(resolveMemorySystemAccess({
      agentId: "denied",
      spaceKind: "shared",
      ownerAgentId: null,
      access,
      policy: NO_MEMORY_SYSTEM_SCOPE,
    })).toMatchObject({
      read: false,
      write: false,
      search: false,
      legacyNamedOverlay: false,
      scope: "none",
    });
  });

  it("fails closed without a caller identity", () => {
    expect(resolveMemorySystemAccess({
      spaceKind: "shared",
      ownerAgentId: null,
      access,
      policy: policy({ global: true, globalWrite: true }),
    })).toMatchObject({ read: false, write: false, search: false, scope: "none" });
  });

  it("keeps project manage separate from global use", () => {
    const scoped = memorySystemScopePoliciesFromConnections([{
      memoryId: "mixed",
      access: "knowledge_write",
      projectAccess: "knowledge_write",
      globalAccess: "knowledge",
      projectIds: ["project-a"],
      global: true,
    }]);
    expect(scoped.get("mixed")).toEqual({
      projectLinked: true,
      projectWrite: true,
      global: true,
      globalWrite: false,
    });
    expect(globalMemorySystemScopePolicies([{
      scope: "global",
      memoryId: "mixed",
      access: "knowledge",
      createdAt: "now",
      updatedAt: "now",
    }]).get("mixed")?.globalWrite).toBe(false);
  });

  it("keeps global manage separate from project use", () => {
    const scoped = memorySystemScopePoliciesFromConnections([{
      memoryId: "mixed",
      access: "knowledge_write",
      projectAccess: "knowledge",
      globalAccess: "knowledge_write",
      projectIds: ["project-a"],
      global: true,
    }]);
    expect(scoped.get("mixed")).toEqual({
      projectLinked: true,
      projectWrite: false,
      global: true,
      globalWrite: true,
    });
  });

  it("uses the same effective policy in save_memory", () => {
    const row = {
      slug: "shared",
      space_kind: "shared",
      owner_agent_id: null,
      access_json: access,
    } as MemorySystemRow;
    const policies = new Map([["shared", policy({ projectLinked: true })]]);
    expect(accessCheck(row, "project-agent", policies)).toEqual({
      r: true,
      w: false,
      s: true,
    });
    policies.set("shared", policy({ projectLinked: true, projectWrite: true }));
    expect(accessCheck(row, "project-agent", policies).w).toBe(true);
  });

  it("allows retained legacy owners to be removed but never expands shared owners", () => {
    expect(validateLegacyMemoryAccessUpdate({
      memoryId: "shared",
      spaceKind: "shared",
      ownerAgentId: null,
      current: access,
      next: { ...access, owners: [] },
    })).toEqual({ ok: true });
    expect(validateLegacyMemoryAccessUpdate({
      memoryId: "shared",
      spaceKind: "shared",
      ownerAgentId: null,
      current: access,
      next: { ...access, owners: [...access.owners, "new-owner"] },
    })).toMatchObject({ ok: false, code: "owner_access_creation_disabled" });
  });

  it("preserves the canonical primary owner invariant", () => {
    const current = { ...access, owners: [] };
    expect(validateLegacyMemoryAccessUpdate({
      memoryId: "primary",
      spaceKind: "agent",
      ownerAgentId: "owner",
      current,
      next: { ...current, owners: ["owner"] },
    })).toEqual({ ok: true });
    expect(validateLegacyMemoryAccessUpdate({
      memoryId: "primary",
      spaceKind: "agent",
      ownerAgentId: "owner",
      current: { ...access, owners: ["owner"] },
      next: { ...access, owners: [] },
    })).toMatchObject({ ok: false, code: "canonical_owner_required" });
  });
});
