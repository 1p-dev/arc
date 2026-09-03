import {
  listGlobalMemoryConnections,
  resolveMemoryConnections,
  type GlobalMemoryConnection,
  type ResolvedMemoryConnection,
} from "../projects/memory-connections.js";
import { NO_MEMORY_SYSTEM_SCOPE, type MemorySystemScopePolicy } from "./memory-system-access.js";

/** Resolve project and global shared-Memory policy once for a runtime call. */
export function resolveMemorySystemScopePolicies(
  projectId?: string,
  inheritedProjectIds: readonly string[] = [],
): Map<string, MemorySystemScopePolicy> {
  if (!projectId) {
    return globalMemorySystemScopePolicies(listGlobalMemoryConnections());
  }
  return memorySystemScopePoliciesFromConnections(
    resolveMemoryConnections({
      projectId,
      inheritedProjectIds: [...inheritedProjectIds],
    }),
  );
}

export function memorySystemScopePoliciesFromConnections(
  connections: readonly ResolvedMemoryConnection[],
): Map<string, MemorySystemScopePolicy> {
  const policies = new Map<string, MemorySystemScopePolicy>();
  for (const connection of connections) {
    policies.set(connection.memoryId, {
      projectLinked: connection.projectIds.length > 0,
      projectWrite: connection.projectAccess === "knowledge_write",
      global: connection.global,
      globalWrite: connection.globalAccess === "knowledge_write",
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
