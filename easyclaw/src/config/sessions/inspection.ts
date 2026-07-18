import path from "node:path";
import { isValidAgentId, normalizeAgentId } from "../../routing/session-key.js";
import { resolveStateDir } from "../paths.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { resolveStorePath } from "./paths.js";
import {
  inspectSessionsDbNamespace,
  inspectSessionsDbNamespaceInventory,
  preflightSessionsDbSchema,
  sessionStoreNamespace,
  type SessionDbInspectionIssue,
  withSessionsDbPathSync,
} from "./sessions-db.js";
import {
  invalidateSessionStoreMigrationOutcomeForInspection,
  inspectSessionStoreLegacyMigration,
  inspectSessionStoreLegacyPaths,
  type SessionStoreLegacyMigrationIssue,
  type SessionStoreLegacySource,
  type SessionStoreMigrationState,
} from "./store.js";
import {
  resolveAllAgentSessionStoreTargetsSyncWithDiagnostics,
  type SessionStoreDiscoveryIssue,
  type SessionStoreTarget,
} from "./targets.js";

export type { SessionStoreLegacySource, SessionStoreMigrationState } from "./store.js";
export type { SessionStoreDiscoveryIssue } from "./targets.js";

export type SessionStoreNamespaceState = "ready" | "empty" | "absent" | "blocked";

export type SessionStoreInspectionIssue =
  | SessionDbInspectionIssue
  | SessionStoreLegacyMigrationIssue;

export type SessionStoreNamespaceInspection = {
  agentId: string;
  storePath: string;
  namespace: string;
  state: SessionStoreNamespaceState;
  rowCount: number;
  migration: SessionStoreMigrationState;
  legacySource: SessionStoreLegacySource;
  issues: SessionStoreInspectionIssue[];
};

export type SessionStoreInspectionReport = {
  complete: boolean;
  targets: SessionStoreNamespaceInspection[];
  discoveryIssues: SessionStoreDiscoveryIssue[];
  databaseIssues: SessionDbInspectionIssue[];
};

export type InspectSessionStoreNamespacesOptions = {
  env?: NodeJS.ProcessEnv;
  /** Retired or legacy-referenced agents absent from current configuration. */
  additionalAgentIds?: readonly string[];
};

function issueKey(issue: SessionStoreInspectionIssue): string {
  return `${issue.code}:${issue.errno ?? ""}:${"sessionKey" in issue ? (issue.sessionKey ?? "") : ""}`;
}

function stableIssues(issues: SessionStoreInspectionIssue[]): SessionStoreInspectionIssue[] {
  const unique = new Map<string, SessionStoreInspectionIssue>();
  for (const issue of issues) unique.set(issueKey(issue), issue);
  return [...unique.values()].sort((left, right) => issueKey(left).localeCompare(issueKey(right)));
}

function isCanonicalAgentNamespace(namespace: string): boolean {
  return (
    namespace === namespace.toLowerCase() &&
    isValidAgentId(namespace) &&
    normalizeAgentId(namespace) === namespace
  );
}

function comparableStorePath(storePath: string): string {
  const resolved = path.resolve(storePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function sortDiscoveryIssues(issues: SessionStoreDiscoveryIssue[]): void {
  issues.sort((left, right) =>
    `${left.code}:${left.agentId ?? ""}:${left.errno ?? ""}`.localeCompare(
      `${right.code}:${right.agentId ?? ""}:${right.errno ?? ""}`,
    ),
  );
}

function inspectTarget(target: SessionStoreTarget): SessionStoreNamespaceInspection {
  const initialDb = inspectSessionsDbNamespace(target.storePath);
  if (initialDb.issues.length > 0) {
    const legacy = inspectSessionStoreLegacyPaths(target.storePath);
    const issues = stableIssues([...initialDb.issues, ...legacy.issues]);
    return {
      ...target,
      namespace: initialDb.namespace,
      state: "blocked",
      rowCount: initialDb.rowCount,
      migration: "pending",
      legacySource: legacy.legacySource,
      issues,
    };
  }

  const legacy = inspectSessionStoreLegacyMigration(target.storePath);
  const db = inspectSessionsDbNamespace(target.storePath);
  const issues = stableIssues([...legacy.issues, ...db.issues]);
  const state: SessionStoreNamespaceState =
    issues.length > 0 || legacy.migration === "failed" || legacy.migration === "pending"
      ? "blocked"
      : db.rowCount > 0
        ? "ready"
        : db.markerPresent || legacy.sessionsDirectoryExists
          ? "empty"
          : "absent";
  return {
    ...target,
    namespace: db.namespace,
    state,
    rowCount: db.rowCount,
    migration: legacy.migration,
    legacySource: legacy.legacySource,
    issues,
  };
}

/**
 * Authoritative cold-path inspection for destructive migrations. It resolves
 * configured and retired agent namespaces centrally, validates every raw row,
 * and preserves unavailable/corrupt states instead of reporting false emptiness.
 */
export function inspectSessionStoreNamespacesSync(
  cfg: OpenClawConfig,
  options: InspectSessionStoreNamespacesOptions = {},
): SessionStoreInspectionReport {
  const env = options.env ?? process.env;
  const discovered = resolveAllAgentSessionStoreTargetsSyncWithDiagnostics(cfg, { env });
  const discoveryIssues = [...discovered.issues];
  const targetsByAgentId = new Map(
    discovered.targets.map((target) => [target.agentId, target] as const),
  );

  for (const rawAgentId of options.additionalAgentIds ?? []) {
    if (!rawAgentId.trim()) {
      discoveryIssues.push({ code: "target_invalid" });
      continue;
    }
    const agentId = normalizeAgentId(rawAgentId);
    try {
      const storePath = resolveStorePath(cfg.session?.store, { agentId, env });
      const existingForAgent = targetsByAgentId.get(agentId);
      if (existingForAgent && existingForAgent.storePath !== storePath) {
        discoveryIssues.push({ code: "target_invalid", agentId });
        continue;
      }
      if (!existingForAgent) {
        targetsByAgentId.set(agentId, { agentId, storePath });
      }
    } catch {
      discoveryIssues.push({ code: "target_invalid", agentId });
    }
  }

  const databasePath = path.join(resolveStateDir(env), "sessions.db");
  const schema = preflightSessionsDbSchema(databasePath);
  if (!schema.accepted) {
    sortDiscoveryIssues(discoveryIssues);
    return {
      complete: false,
      targets: [],
      discoveryIssues,
      databaseIssues: schema.issue ? [schema.issue] : [{ code: "db_schema_invalid" }],
    };
  }

  return withSessionsDbPathSync(databasePath, () => {
    const inventory = inspectSessionsDbNamespaceInventory();
    if (inventory.issues.length > 0) {
      sortDiscoveryIssues(discoveryIssues);
      return {
        complete: false,
        targets: [],
        discoveryIssues,
        databaseIssues: inventory.issues,
      };
    }

    const representedNamespaces = new Set(
      [...targetsByAgentId.values()].map((target) => sessionStoreNamespace(target.storePath)),
    );
    for (const persisted of inventory.namespaces) {
      if (representedNamespaces.has(persisted.namespace)) {
        continue;
      }
      if (!isCanonicalAgentNamespace(persisted.namespace)) {
        discoveryIssues.push({ code: "unmapped_db_namespace" });
        continue;
      }
      const agentId = persisted.namespace;
      const existingForAgent = targetsByAgentId.get(agentId);
      if (existingForAgent) {
        discoveryIssues.push({ code: "unmapped_db_namespace" });
        continue;
      }
      try {
        const storePath = resolveStorePath(cfg.session?.store, { agentId, env });
        if (sessionStoreNamespace(storePath) !== persisted.namespace) {
          discoveryIssues.push({ code: "unmapped_db_namespace" });
          continue;
        }
        targetsByAgentId.set(agentId, { agentId, storePath });
        representedNamespaces.add(persisted.namespace);
      } catch {
        discoveryIssues.push({ code: "unmapped_db_namespace" });
      }
    }

    const resolvedTargets = [...targetsByAgentId.values()].sort((left, right) =>
      left.agentId.localeCompare(right.agentId),
    );
    const storePathByNamespace = new Map<string, string>();
    let namespaceCollision = false;
    for (const target of resolvedTargets) {
      const namespace = sessionStoreNamespace(target.storePath);
      const comparablePath = comparableStorePath(target.storePath);
      const existingPath = storePathByNamespace.get(namespace);
      if (existingPath !== undefined && existingPath !== comparablePath) {
        namespaceCollision = true;
      } else {
        storePathByNamespace.set(namespace, comparablePath);
      }
    }
    if (namespaceCollision) {
      discoveryIssues.push({ code: "namespace_target_collision" });
      sortDiscoveryIssues(discoveryIssues);
      return {
        complete: false,
        targets: [],
        discoveryIssues,
        databaseIssues: [],
      };
    }

    for (const target of resolvedTargets) {
      invalidateSessionStoreMigrationOutcomeForInspection(target.storePath);
    }
    try {
      const targets = resolvedTargets.map(inspectTarget);
      sortDiscoveryIssues(discoveryIssues);
      return {
        complete:
          discoveryIssues.length === 0 && targets.every((target) => target.state !== "blocked"),
        targets,
        discoveryIssues,
        databaseIssues: [],
      };
    } finally {
      for (const target of resolvedTargets) {
        invalidateSessionStoreMigrationOutcomeForInspection(target.storePath);
      }
    }
  });
}
