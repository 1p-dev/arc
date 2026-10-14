import type { VaultRef } from "../../vault/types.js";

export type FoldSourceProjectSummary = {
  id: string;
  name: string;
};

export type ManualFoldSourceItem = {
  id: string;
  displayName: string;
  endpointUrl: string;
  foldProjectId: string;
  hasApiKey: boolean;
  linkedToProject: boolean;
  linkedProjectCount: number;
  updatedAt: string;
};

export type FoldSourcesListInput = {
  project?: string;
  query?: string;
  cursor?: string;
  limit?: number;
};

export type FoldSourcesListResult = {
  project: FoldSourceProjectSummary;
  items: ManualFoldSourceItem[];
  total: number;
  nextCursor: string | null;
};

export type FoldSourceCreateInput = {
  project?: string;
  displayName: string;
  endpointUrl: string;
  foldProjectId: string;
  credentialRef?: VaultRef;
  linkToProject?: boolean;
};

export type FoldSourceUpdateInput = {
  project?: string;
  id: string;
  displayName?: string;
  endpointUrl?: string;
  foldProjectId?: string;
  credentialRef?: VaultRef;
  linkToProject?: boolean;
};

export type FoldSourceDeleteInput = {
  project?: string;
  id: string;
  confirm?: string;
};

export type FoldSourceMutationResult = {
  ok: true;
  source: ManualFoldSourceItem;
};

export type FoldSourceDeleteResult = {
  ok: true;
  id: string;
};

export type FoldSourcesCallContext = {
  actor: string;
  currentProjectId?: string;
  callerAgentId?: string;
  requireProjectAccess?: boolean;
};

export class FoldSourcesError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "FoldSourcesError";
    this.code = code;
    this.details = details;
  }
}

const NATIVE_VAULT_REF_KEYS = new Set(["source", "provider", "id"]);
const LEGACY_CREDENTIAL_FIELDS = new Set([
  "apiKey",
  "api_key",
  "apiKeyToken",
  "api_key_token",
  "credential",
  "key",
  "secret",
  "token",
  "value",
]);

export function parseFoldSourceCredentialRef(value: unknown): VaultRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new FoldSourcesError(
      "invalid_credential_ref",
      "credentialRef must be a permanent native Player One VaultRef object. Raw credentials and legacy vault: tokens are not accepted.",
    );
  }
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => !NATIVE_VAULT_REF_KEYS.has(key))) {
    throw new FoldSourcesError("invalid_credential_ref", "credentialRef must contain only source, provider and id.");
  }
  const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
  if (candidate.source !== "vault" || candidate.provider !== "player-one" || !id || id.length > 200) {
    throw new FoldSourcesError(
      "invalid_credential_ref",
      "credentialRef must be a permanent native Player One VaultRef object.",
    );
  }
  return { source: "vault", provider: "player-one", id };
}

export function optionalFoldSourceCredentialRef(value: unknown): VaultRef | undefined {
  return value === undefined ? undefined : parseFoldSourceCredentialRef(value);
}

export function rejectLegacyFoldSourceCredentialInput(input: Record<string, unknown>): void {
  if (!Object.keys(input).some((key) => LEGACY_CREDENTIAL_FIELDS.has(key))) {
    return;
  }
  throw new FoldSourcesError(
    "raw_credential_rejected",
    "Raw credentials and legacy vault: tokens are not accepted. Use credentialRef from permanent secure browser capture.",
  );
}
