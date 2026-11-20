import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  NO_MEMORY_SYSTEM_SCOPE,
  resolveMemorySystemAccess,
  validateLegacyMemoryAccessUpdate,
  type MemorySystemScopePolicy,
} from "../../runtime/src/knowledge/memory-system-access.js";
import {
  globalMemorySystemScopePolicies,
  memorySystemScopePoliciesFromConnections,
} from "../../runtime/src/knowledge/memory-system-access-store.js";
import type { AccessJson } from "../../runtime/src/knowledge/memory-systems.js";
import type { MemorySystemRow } from "../../runtime/src/knowledge/memory-systems.js";
import { accessCheck } from "../../runtime/src/memory-save/route.js";
import { jailReadAccess } from "../../runtime/src/knowledge/sandbox-memory-search.js";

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
      new URL("../../runtime/src/knowledge/memory-system-manage.ts", import.meta.url),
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
      inherited: null,
    }]);
    expect(scoped.get("mixed")).toEqual({
      projectLinked: true,
      projectWrite: true,
      global: true,
      globalWrite: false,
      inheritedFrom: null,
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
      inherited: null,
    }]);
    expect(scoped.get("mixed")).toEqual({
      projectLinked: true,
      projectWrite: false,
      global: true,
      globalWrite: true,
      inheritedFrom: null,
    });
  });

  it("uses the same effective policy in save_memory", () => {
    const row = {
      slug: "shared",
      memory_id: "shared-memory-id",
      space_kind: "shared",
      owner_agent_id: null,
      access_json: access,
    } as MemorySystemRow;
    // Policies are keyed by the space's registry id, its memory_id, as its links are.
    const policies = new Map([["shared-memory-id", policy({ projectLinked: true })]]);
    expect(accessCheck(row, "project-agent", policies)).toEqual({
      r: true,
      w: false,
      s: true,
    });
    policies.set("shared-memory-id", policy({ projectLinked: true, projectWrite: true }));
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

describe("sandboxed effective Memory Space access", () => {
  // The Sandy incident (2026-08-18): a jailed agent linked into a project
  // resolved every project-connected internal memory like a trusted agent, so
  // the context_connections preview reported Business Brain/Test1/Test2 as a
  // sandboxed agent's automatic context. The resolver must apply the jail
  // rule itself; the jail tools' stricter check must never disagree with it.
  const projectEdge = policy({ projectLinked: true, projectWrite: true });
  const globalEdge = policy({ global: true, globalWrite: true });

  it("never grants a jailed agent project or global scope on an internal space", () => {
    for (const edge of [projectEdge, globalEdge]) {
      expect(resolveMemorySystemAccess({
        agentId: "sandy",
        spaceKind: "shared",
        ownerAgentId: null,
        access: { audience: "internal", owners: [], agents: { "*": { r: true, w: true, s: true } } },
        policy: edge,
        sandboxed: true,
      })).toMatchObject({ read: false, write: false, search: false, scope: "none" });
    }
  });

  it("keeps the jailed agent's own primary space fully accessible", () => {
    expect(resolveMemorySystemAccess({
      agentId: "sandy",
      spaceKind: "agent",
      ownerAgentId: "sandy",
      access: { audience: "public", owners: ["sandy"], agents: { "*": { r: false, w: false, s: false }, sandy: { r: true, w: true, s: true } } },
      policy: NO_MEMORY_SYSTEM_SCOPE,
      sandboxed: true,
    })).toMatchObject({ read: true, write: true, search: true, primaryOwner: true, scope: "primary" });
  });

  it("honours named grants and the public wildcard, read/search only", () => {
    const named = resolveMemorySystemAccess({
      agentId: "sandy",
      spaceKind: "shared",
      ownerAgentId: null,
      access: { audience: "internal", owners: [], agents: { sandy: { r: true, w: false, s: true } } },
      policy: projectEdge,
      sandboxed: true,
    });
    expect(named).toMatchObject({ read: true, write: false, search: true, scope: "legacy" });

    const publicFallback = resolveMemorySystemAccess({
      agentId: "sandy",
      spaceKind: "shared",
      ownerAgentId: null,
      access: { audience: "public", owners: [], agents: { "*": { r: true, w: true, s: true } } },
      policy: NO_MEMORY_SYSTEM_SCOPE,
      sandboxed: true,
    });
    expect(publicFallback).toMatchObject({ read: true, write: false, search: true });
  });

  it("keeps the legacy owners overlay readable in the jail, never writable", () => {
    // jailReadAccess honours access_json.owners; the clamp matches it, but a
    // jailed legacy owner still gains no write.
    expect(resolveMemorySystemAccess({
      agentId: "sandy",
      spaceKind: "shared",
      ownerAgentId: null,
      access: { audience: "internal", owners: ["sandy"], agents: {} },
      policy: NO_MEMORY_SYSTEM_SCOPE,
      sandboxed: true,
    })).toMatchObject({ read: true, write: false, search: true, legacyOwnerOverlay: true });
  });

  it("agrees with the jail tools' own read check on every grant shape", () => {
    const shapes: Array<{ audience: "internal" | "public"; agents: AccessJson["agents"]; owners?: string[] }> = [
      { audience: "internal", agents: { "*": { r: true, w: true, s: true } } },
      { audience: "public", agents: { "*": { r: true, w: false, s: false } } },
      { audience: "public", agents: { "*": { r: false, w: false, s: false } } },
      { audience: "internal", agents: { sandy: { r: true, w: false, s: false } } },
      { audience: "internal", agents: { sandy: { r: false, w: true, s: false } } },
      { audience: "public", agents: { sandy: { r: false, w: false, s: false }, "*": { r: true, w: false, s: false } } },
      { audience: "internal", agents: {}, owners: ["sandy"] },
    ];
    for (const shape of shapes) {
      const row = {
        slug: "probe",
        audience: shape.audience,
        access_json: { audience: shape.audience, owners: shape.owners ?? [], agents: shape.agents },
      } as unknown as MemorySystemRow;
      const jail = jailReadAccess(row, "sandy") !== null;
      const resolver = resolveMemorySystemAccess({
        agentId: "sandy",
        spaceKind: "shared",
        ownerAgentId: null,
        access: row.access_json,
        policy: policy({ projectLinked: true, projectWrite: true, global: true, globalWrite: true }),
        sandboxed: true,
      });
      expect(resolver.read, `read parity for ${JSON.stringify(shape)}`).toBe(jail);
    }
  });
});
