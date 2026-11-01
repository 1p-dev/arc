import {
  listGlobalMemoryConnections,
  resolveMemoryConnections,
  type GlobalMemoryConnection,
  type ResolvedMemoryConnection,
} from "../projects/memory-connections.js";
import { NO_MEMORY_SYSTEM_SCOPE, type MemorySystemScopePolicy } from "./memory-system-access.js";

/**
 * Resolve project and global shared-Memory policy once for a runtime call.
 * The project's ancestors are walked by the project store; nothing here takes
 * ancestor ids by hand.
 */
export function resolveMemorySystemScopePolicies(projectId?: string): Map<string, MemorySystemScopePolicy> {
  if (!projectId) {
    return globalMemorySystemScopePolicies(listGlobalMemoryConnections());
  }
  return memorySystemScopePoliciesFromConnections(resolveMemoryConnections({ projectId }));
}

/**
 * Inherited access counts as project access (operator, 2026-11-01: inherited
 * knowledge behaves exactly like a direct connection at that level), so the
 * clamps in `resolveMemorySystemAccess` apply to it unchanged.
 */
export function memorySystemScopePoliciesFromConnections(
  connections: readonly ResolvedMemoryConnection[],
): Map<string, MemorySystemScopePolicy> {
  const policies = new Map<string, MemorySystemScopePolicy>();
  for (const connection of connections) {
    const direct = connection.projectIds.length > 0;
    policies.set(connection.memoryId, {
      projectLinked: direct || Boolean(connection.inherited),
      projectWrite:
        connection.projectAccess === "knowledge_write" || connection.inherited?.access === "knowledge_write",
      global: connection.global,
      globalWrite: connection.globalAccess === "knowledge_write",
      inheritedFrom:
        !direct && connection.inherited
          ? {
              projectId: connection.inherited.fromProjectId,
              projectName: connection.inherited.fromProjectName,
              depth: connection.inherited.depth,
            }
          : null,
    });
  }
  return policies;
}

export function globalMemorySystemScopePolicies(
  connections: readonly GlobalMemoryConnection[],
): Map<string, MemorySystemScopePolicy> {
  return new Map(
    connections.map((connection) => [
      connection.memoryId,
      {
        ...NO_MEMORY_SYSTEM_SCOPE,
        global: true,
        globalWrite: connection.access === "knowledge_write",
      },
    ]),
  );
}

export function memorySystemScopePolicy(
  policies: ReadonlyMap<string, MemorySystemScopePolicy> | undefined,
  memoryId: string,
): MemorySystemScopePolicy {
  return policies?.get(memoryId) ?? NO_MEMORY_SYSTEM_SCOPE;
}
