import type { VaultRef } from "../../vault/types.js";
import type { FoldSourceBackend } from "./fold-space.js";

export type FoldSourceProjectSummary = {
  id: string;
  name: string;
};

export type ManualFoldSourceItem = {
  id: string;
  displayName: string;
  /** Which service answers for it: Fold Opensource, or Fold Spaces. */
  backend: FoldSourceBackend;
  /** For a Fold Space, its query address. */
  endpointUrl: string;
  /** For a Fold Space, its space id. */
  foldProjectId: string;
  /** For a Fold Space, its control address, where writes will go. */
  controlUrl?: string;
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
  /** Defaults to "fold". */
  backend?: FoldSourceBackend;
  endpointUrl: string;
  foldProjectId: string;
  controlUrl?: string;
  credentialRef?: VaultRef;
  linkToProject?: boolean;
};

export type FoldSourceUpdateInput = {
  project?: string;
  id: string;
  displayName?: string;
  /** A source keeps its backend; naming another one is refused. */
  backend?: FoldSourceBackend;
  endpointUrl?: string;
  foldProjectId?: string;
  controlUrl?: string;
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
  /** The source is made for a memory connected from this memory account, whose
   *  connect already checked what else reaches the space. Set only by the
   *  memory accounts' own code, never from a tool's or a page's input. */
  connectingMemoryOf?: string;
  /** The connected memory's own index record this call may change or take
   *  again, by its source id: no other source is ever taken over by a
   *  connect. Set only by the memory accounts' own code, with `connectingMemoryOf`. */
  memoryIndexRecord?: string;
};

/** A Fold project's durable id, as Fold writes one: a UUID. Anything else a person types for a project is its slug. */
export const FOLD_PROJECT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
      "credentialRef must be a permanent native VaultRef object. Raw credentials and legacy vault: tokens are not accepted.",
    );
  }
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => !NATIVE_VAULT_REF_KEYS.has(key))) {
    throw new FoldSourcesError("invalid_credential_ref", "credentialRef must contain only source, provider and id.");
  }
  const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
  if (candidate.source !== "vault" || candidate.provider !== "player-one" || !id || id.length > 200) {
    throw new FoldSourcesError("invalid_credential_ref", "credentialRef must be a permanent native VaultRef object.");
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
