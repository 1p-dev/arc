import type { VaultItemKind, VaultRef } from "../types.js";

export type VaultMigrationSourceType =
  | "process-env"
  | "config-env"
  | "openclaw-config"
  | "auth-profile";

export interface VaultMigrationCandidateReport {
  sourceId: string;
  sourceType: VaultMigrationSourceType;
  sourceName: string;
  title: string;
  kind: VaultItemKind;
  providers: string[];
  consumers: string[];
  precedence: number;
  conflictGroupId?: string;
  duplicateSourceId?: string;
  status: "ready" | "already-imported";
}

export interface VaultMigrationUnknownCandidate {
  sourceId: string;
  sourceType: VaultMigrationSourceType;
  sourceName: string;
  status: "review-required";
}

export interface VaultMigrationScanResult {
  candidates: VaultMigrationCandidateReport[];
  unknown: VaultMigrationUnknownCandidate[];
  summary: {
    ready: number;
    alreadyImported: number;
    conflicts: number;
    duplicates: number;
    reviewRequired: number;
  };
}

export interface VaultMigrationImportRecord {
  sourceId: string;
  sourceType: VaultMigrationSourceType;
  sourceName: string;
  providers: string[];
  ref?: VaultRef;
  status: "imported" | "already-imported" | "rotated" | "failed";
  conflictGroupId?: string;
  duplicateOf?: VaultRef;
  error?: "vault_unavailable";
}

export interface VaultMigrationImportResult {
  records: VaultMigrationImportRecord[];
  summary: Record<VaultMigrationImportRecord["status"], number>;
}

export interface VaultMigrationCandidate extends VaultMigrationCandidateReport {
  /** Non-enumerable in constructed candidates so reports cannot serialize it. */
  material: Buffer;
  /** Original environment entry when one entry expands to several credentials. */
  environmentSource?: { name: string; rawValue: Buffer };
  tokenCredential: boolean;
  oauthCredential: boolean;
  /** Providers that need auth-profile cutover. Defaults to `providers`; empty for direct integrations. */
  authProfileProviders?: string[];
  /** Config paths that replace an observed integration environment fallback. */
  configTargets?: string[];
  /** Provider credentials are shared with trusted agents; narrower integration credentials opt out. */
  shareWithTrustedAgents?: boolean;
}
