import type { AgentMessage } from "@earendil-works/pi-agent-core";

/**
 * Where a turn's input came from, as the one vocabulary every reader compares
 * against.
 *
 * `remote_peer` is an A2A peer on another Easy instance, and it is a fourth
 * kind rather than a reuse of either neighbour. Not `external_user`: that kind
 * is the flag `chat.send` reads to suppress a session's owner-authority
 * inheritance, and it is also what the external-user activity index and the
 * auto-titler take as "a human typed this into the dashboard". Not
 * `inter_session`: the UI and the team-chat context builder read that kind as
 * "another LOCAL agent sent this", and a peer is not a local session. A remote
 * peer must be false for both readings, which is exactly what a fourth kind is.
 */
export const INPUT_PROVENANCE_KIND_VALUES = [
  "external_user",
  "inter_session",
  "internal_system",
  "remote_peer",
] as const;

export type InputProvenanceKind = (typeof INPUT_PROVENANCE_KIND_VALUES)[number];

export type InputProvenance = {
  kind: InputProvenanceKind;
  originSessionId?: string;
  sourceSessionKey?: string;
  sourceChannel?: string;
  sourceTool?: string;
  continuationId?: string;
};

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function isInputProvenanceKind(value: unknown): value is InputProvenanceKind {
  return typeof value === "string" && (INPUT_PROVENANCE_KIND_VALUES as readonly string[]).includes(value);
}

export function normalizeInputProvenance(value: unknown): InputProvenance | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (!isInputProvenanceKind(record.kind)) {
    return undefined;
  }
  return {
    kind: record.kind,
    originSessionId: normalizeOptionalString(record.originSessionId),
    sourceSessionKey: normalizeOptionalString(record.sourceSessionKey),
    sourceChannel: normalizeOptionalString(record.sourceChannel),
    sourceTool: normalizeOptionalString(record.sourceTool),
    continuationId: normalizeOptionalString(record.continuationId),
  };
}

export function applyInputProvenanceToUserMessage(
  message: AgentMessage,
  inputProvenance: InputProvenance | undefined,
): AgentMessage {
  if (!inputProvenance) {
    return message;
  }
  if ((message as { role?: unknown }).role !== "user") {
    return message;
  }
  const existing = normalizeInputProvenance((message as { provenance?: unknown }).provenance);
  if (existing) {
    return message;
  }
  return {
    ...(message as unknown as Record<string, unknown>),
    provenance: inputProvenance,
  } as unknown as AgentMessage;
}

export function isInterSessionInputProvenance(value: unknown): boolean {
  return normalizeInputProvenance(value)?.kind === "inter_session";
}

/**
 * True when this input came from an authenticated A2A peer.
 *
 * The one question a consumer asks about the fourth kind. It never confers
 * local authority: `senderIsExternalUser` is minted only from a declared
 * `external_user`, so a remote peer can neither claim nor inherit the session's
 * owner authority, and that is asserted rather than assumed.
 */
export function isRemotePeerInputProvenance(value: unknown): boolean {
  return normalizeInputProvenance(value)?.kind === "remote_peer";
}

export function isToolsLoadContinuationInputProvenance(value: unknown): boolean {
  const provenance = normalizeInputProvenance(value);
  return provenance?.kind === "internal_system" && provenance.sourceTool === "tools_load";
}

export function hasInterSessionUserProvenance(message: { role?: unknown; provenance?: unknown } | undefined): boolean {
  if (!message || message.role !== "user") {
    return false;
  }
  return isInterSessionInputProvenance(message.provenance);
}
