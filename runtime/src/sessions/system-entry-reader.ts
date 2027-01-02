import { LEGACY_TRANSCRIPT_KEYS } from "../canon/legacy-names.js";
import { normalizeInputProvenance, readFlowInputSource } from "./input-provenance.js";
import { RUN_REFUSAL_SYSTEM_ENTRY_TYPES, systemEntryMemoryPolicy } from "./system-entry.js";

/**
 * The reader side of typed system entries: how a transcript reader tells an
 * entry from somebody's words, what it calls one, and whether a memory keeps
 * it. The catalogue and the per-type memory policy are in `./system-entry.ts`;
 * this is apart from it only so that module keeps no runtime imports (the flow
 * rule below needs `./input-provenance.ts`, which the vault seam does not).
 */

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Is this transcript message a system entry rather than somebody's words?
 *
 * An entry is stored as a `role: "user"` row, so a reader that goes by role
 * alone files it under the operator: memory said the operator had written an
 * Sidekick line, and a mode change counted as a turn. Every reader that
 * labels or counts a chat's messages asks this one question instead.
 *
 * One answer for each shape an entry takes:
 *   - as stored: `playerOneSystem`, or `LEGACY_TRANSCRIPT_KEYS.system` on a row
 *     an older build wrote, whatever its type. A type an older catalogue knew
 *     and this one does not is still an entry, so this checks for the object,
 *     never for a valid type;
 *   - as the gateway reader surfaces it: `__playerOne.system` (`chat.history`);
 *   - as converted for the model, live or replayed: the adapter drops
 *     `playerOneSystem` and stamps `provenance.kind = "internal_system"`;
 *   - a platform row with that provenance and no type at all (a `tools_load`
 *     or fallback continuation).
 *
 * A flow's message is the one `internal_system` row that is conversation: it
 * is the turn, and is labelled as the flow's (#770).
 *
 * `sessions_history` classifies through this, so every reader agrees with what
 * an agent reading a chat there sees.
 */
export function isTypedSystemEntry(message: unknown): boolean {
  const record = asRecord(message);
  if (!record) {
    return false;
  }
  if (
    asRecord(record.playerOneSystem ?? record[LEGACY_TRANSCRIPT_KEYS.system]) ||
    asRecord(asRecord(record.__playerOne)?.system)
  ) {
    return true;
  }
  return (
    normalizeInputProvenance(record.provenance)?.kind === "internal_system" && !readFlowInputSource(record.provenance)
  );
}

/** The metadata a system entry carries, as stored or as the reader surfaces it. */
export function readSystemEntryMeta(message: unknown): Record<string, unknown> | undefined {
  const record = asRecord(message);
  return (
    asRecord(record?.playerOneSystem ?? record?.[LEGACY_TRANSCRIPT_KEYS.system]) ??
    asRecord(asRecord(record?.__playerOne)?.system)
  );
}

/**
 * The type a system entry carries, as stored or as the reader surfaces it.
 * Undefined for conversation and for a platform row without a type. Not
 * checked against the catalogue: a label names what the row says it is.
 */
export function readSystemEntryType(message: unknown): string | undefined {
  const meta = readSystemEntryMeta(message);
  return typeof meta?.type === "string" && meta.type ? meta.type : undefined;
}

/**
 * An entry for the person alone (`data.cardOnly`): the web app draws its card, and no agent answering in the chat is
 * given it. An approval's own entries under a permission mode, a request to join a share, and a failed run whose
 * outside contact was told one sentence.
 */
export function isCardOnlySystemEntry(message: unknown): boolean {
  return asRecord(readSystemEntryMeta(message)?.data)?.cardOnly === true;
}

function isFailureType(type: string | undefined): boolean {
  return type !== undefined && (RUN_REFUSAL_SYSTEM_ENTRY_TYPES as readonly string[]).includes(type);
}

/**
 * Is this entry the record of a refused or failed run (`RUN_REFUSAL_SYSTEM_ENTRY_TYPES`), for whoever reads the chat
 * as text? Decided by the entry's type, never by its words. One for the person alone isn't.
 */
export function isRunRefusalEntry(message: unknown): boolean {
  return isFailureType(readSystemEntryType(message)) && !isCardOnlySystemEntry(message);
}

/** A failed run's entry for the person alone. A run a restart refused has the restart's own type. */
export function isCardOnlyFailureEntry(message: unknown): boolean {
  const type = readSystemEntryType(message);
  return (isFailureType(type) || type === "gateway-restart") && isCardOnlySystemEntry(message);
}

/** How every reader names a system entry: `System:<type>`, or `System` for one without a type. */
export function systemEntryLabel(message: unknown): string {
  const type = readSystemEntryType(message);
  return type ? `System:${type}` : "System";
}

/**
 * Does a memory keep this system entry (`SYSTEM_ENTRY_MEMORY_POLICY`)? False
 * for a platform row without a type and for a type this catalogue does not
 * know.
 */
export function isSystemEntryKeptInMemory(message: unknown): boolean {
  return systemEntryMemoryPolicy(readSystemEntryType(message)) === "keep";
}
