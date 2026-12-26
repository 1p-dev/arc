/**
 * Pure per-session execution target contract, validation, and consistency checks.
 *
 * A `SessionTarget` is a runtime-authored, owner-bound record stored once on a session
 * (`SessionEntry.sessionTarget`) distinguishing native Arc execution (`kind: "native"`,
 * `harness: "arc"`) from external harness execution (`kind: "harness"`, `harness: HarnessId`,
 * `place: PlaceRef`, and `signIn` when the harness uses a fixed machine sign-in store).
 *
 * Pure module: imports no session store or gateway modules so callers in lightweight chunks
 * never pull store/gateway graphs across dynamic-import boundaries. Persistence lives in
 * `sessions/session-target-store.ts`.
 *
 * Authority boundaries:
 * - Absent `sessionTarget` preserves all existing legacy session semantics.
 * - Agent registration, machine authorization, project/pool policy, model, effort, route,
 *   account pins, reach, and conversation handles remain in their existing owners.
 * - A `signIn` reference identifies a machine sign-in store location only, never credentials
 *   and never proof of the signed-in account identity (which later integration revalidates).
 */

import { readA2aPeerText } from "../a2a/peer-text.js";
import { decodeHarnessHandle, type HarnessHandleState } from "../acp/harness-client/handle.js";
import type { PlaceRef } from "../acp/harness-client/place/types.js";
import {
  type HarnessId,
  isEndpointRoutedHarness,
  isHarnessId,
  isMachineSignedInHarness,
  ownSignInProviderOf,
} from "../canon/harnesses/index.js";
import {
  isMachineSignInHome,
  isVirtualAccountProfileId,
  machineSignInProfileId,
  machineSignInTargetOfProfile,
} from "../canon/machine-sign-in.js";
import {
  type HarnessSessionTarget,
  NATIVE_SESSION_HARNESS,
  type NativeSessionTarget,
  SESSION_TARGET_VERSION,
  type SessionAcpMeta,
  type SessionEntry,
  type SessionTarget,
  type SessionTargetSignInRef,
} from "../config/sessions/types.js";
import { isMachineRefusal, MACHINE_LIMITS, readNodeId } from "../machines/validate.js";
import { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } from "../projects/types.js";
import { isAcpSessionKey, isValidAgentId, normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";

/** `sessions.create` refuses `nativeTarget` from any connection but the runtime's own. */
export const NATIVE_TARGET_NOT_STATED =
  "nativeTarget is stated only by the runtime's own connection, when it starts a chat on Arc";

export type SessionTargetErrorCode =
  | "invalid_target"
  | "unexpected_field"
  | "unsupported_version"
  | "invalid_session_key"
  | "session_key_mismatch"
  | "session_key_conflict"
  | "invalid_agent"
  | "agent_mismatch"
  | "invalid_kind"
  | "invalid_harness"
  | "invalid_place"
  | "place_conflict"
  | "missing_sign_in"
  | "invalid_sign_in"
  | "sign_in_conflict"
  | "invalid_recorded_at"
  | "acp_metadata_conflict"
  | "handle_conflict"
  | "existing_target_invalid"
  | "target_conflict";

export type SessionTargetValidationResult =
  | { ok: true; target: SessionTarget }
  | { ok: false; code: SessionTargetErrorCode; error: string };

export type SessionTargetReadResult =
  | { status: "absent" }
  | { status: "valid"; target: SessionTarget }
  | { status: "invalid"; code: SessionTargetErrorCode; error: string };

export type SessionTargetHandleMatchResult = { ok: true } | { ok: false; code: "handle_conflict"; error: string };

export type SessionTargetCreateSignInInput = {
  /** Machine sign-in provider; derived from `ownSignInProviderOf(harness)` when omitted. */
  provider?: string;
  /** Optional sign-in home folder name (`isMachineSignInHome`); absent means the account's own home. */
  home?: string;
  /** Canonical machine sign-in store profile id; derived via `machineSignInProfileId` when omitted. */
  profileId?: string;
  /** The account's identity anchor at the start (`SessionTargetSignInRef.expectedEmail`). */
  expectedEmail?: string;
};

export type SessionTargetCreateInput =
  | {
      sessionKey: string;
      agentId?: string;
      kind: "native";
      harness?: typeof NATIVE_SESSION_HARNESS;
      recordedAt?: number;
    }
  | {
      sessionKey: string;
      agentId?: string;
      kind: "harness";
      harness: HarnessId;
      place: PlaceRef;
      signIn?: SessionTargetCreateSignInInput;
      recordedAt?: number;
    };

const NATIVE_TARGET_KEYS = ["version", "sessionKey", "agentId", "kind", "harness", "recordedAt"] as const;
const HARNESS_TARGET_KEYS = [
  "version",
  "sessionKey",
  "agentId",
  "kind",
  "harness",
  "place",
  "signIn",
  "recordedAt",
] as const;
const CREATE_NATIVE_KEYS = ["sessionKey", "agentId", "kind", "harness", "recordedAt"] as const;
const CREATE_HARNESS_KEYS = ["sessionKey", "agentId", "kind", "harness", "place", "signIn", "recordedAt"] as const;
const GATEWAY_PLACE_KEYS = ["kind"] as const;
const SIDEKICK_PLACE_KEYS = ["kind", "name", "nodeId"] as const;
const SIGN_IN_KEYS = ["provider", "profileId", "home", "expectedEmail"] as const;

/** The longest email kept: an address, never a message. */
const MAX_EXPECTED_EMAIL = 254;

type Err = { ok: false; code: SessionTargetErrorCode; error: string };

function fail(code: SessionTargetErrorCode, error: string): Err {
  return { ok: false, code, error };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function assertAllowedKeys(
  value: unknown,
  label: string,
  allowed: readonly string[],
): { ok: true; record: Record<string, unknown> } | Err {
  if (!isPlainRecord(value)) {
    return fail("invalid_target", `${label} must be a plain object.`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      return fail("unexpected_field", `${label} contains unsupported field ${JSON.stringify(key.slice(0, 40))}.`);
    }
  }
  return { ok: true, record: value };
}

function canonicalSessionKey(raw: unknown): { ok: true; sessionKey: string; keyAgentId: string } | Err {
  if (typeof raw !== "string" || !raw.trim()) {
    return fail("invalid_session_key", "sessionKey must be a non-empty canonical agent session key.");
  }
  const normalized = raw.trim().toLowerCase();
  const parsed = parseAgentSessionKey(normalized);
  if (!parsed || !isValidAgentId(parsed.agentId)) {
    return fail("invalid_session_key", "sessionKey must be a valid agent session key.");
  }
  const keyAgentId = normalizeAgentId(parsed.agentId);
  if (keyAgentId === ENGRAM_AGENT_ID || keyAgentId === PASSTHROUGH_AGENT_ID) {
    return fail("invalid_agent", `Agent "${keyAgentId}" cannot hold a session execution target.`);
  }
  return { ok: true, sessionKey: normalized, keyAgentId };
}

function parseBoundAgentId(raw: unknown, expectedAgentId: string): { ok: true; agentId: string } | Err {
  if (typeof raw !== "string" || !raw.trim() || !isValidAgentId(raw)) {
    return fail("invalid_agent", "agentId must be a valid agent identifier.");
  }
  const normalized = normalizeAgentId(raw);
  if (normalized === ENGRAM_AGENT_ID || normalized === PASSTHROUGH_AGENT_ID) {
    return fail("invalid_agent", `Agent "${normalized}" cannot hold a session execution target.`);
  }
  if (normalized !== expectedAgentId) {
    return fail(
      "agent_mismatch",
      `Session target agentId "${normalized}" does not match sessionKey agent "${expectedAgentId}".`,
    );
  }
  return { ok: true, agentId: normalized };
}

function parseRecordedAt(raw: unknown): { ok: true; recordedAt: number } | Err {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
    return fail("invalid_recorded_at", "recordedAt must be a positive integer timestamp in milliseconds.");
  }
  return { ok: true, recordedAt: raw };
}

function parsePlaceRef(raw: unknown): { ok: true; place: PlaceRef } | Err {
  if (!isPlainRecord(raw)) {
    return fail("invalid_place", 'place must be an object with kind "gateway" or "sidekick".');
  }
  const kind = own(raw, "kind");
  if (kind === "gateway") {
    const checked = assertAllowedKeys(raw, "gateway place", GATEWAY_PLACE_KEYS);
    if (!checked.ok) {
      return checked;
    }
    return { ok: true, place: { kind: "gateway" } };
  }
  if (kind === "sidekick") {
    const checked = assertAllowedKeys(raw, "sidekick place", SIDEKICK_PLACE_KEYS);
    if (!checked.ok) {
      return checked;
    }
    const rawName = own(checked.record, "name");
    if (typeof rawName !== "string" || !rawName.trim()) {
      return fail("invalid_place", "sidekick place name must be a non-empty string.");
    }
    const name = readA2aPeerText(rawName.trim(), MACHINE_LIMITS.nodeQueryChars);
    if (name === null) {
      return fail(
        "invalid_place",
        `sidekick place name must be one printable line of at most ${MACHINE_LIMITS.nodeQueryChars} characters.`,
      );
    }
    const nodeId = readNodeId(own(checked.record, "nodeId"));
    if (isMachineRefusal(nodeId)) {
      return fail("invalid_place", `sidekick place nodeId is invalid: ${nodeId.error}.`);
    }
    return { ok: true, place: { kind: "sidekick", name, nodeId } };
  }
  return fail("invalid_place", 'place.kind must be "gateway" or "sidekick".');
}

function parseSignInRef(params: {
  raw: unknown;
  harness: HarnessId;
  place: Extract<PlaceRef, { kind: "sidekick" }>;
}): { ok: true; signIn: SessionTargetSignInRef } | Err {
  const checked = assertAllowedKeys(params.raw, "signIn", SIGN_IN_KEYS);
  if (!checked.ok) {
    return checked;
  }
  const expectedProvider = ownSignInProviderOf(params.harness);
  if (!expectedProvider) {
    return fail("invalid_sign_in", `Harness "${params.harness}" has no machine sign-in provider.`);
  }
  const rawProvider = own(checked.record, "provider");
  if (typeof rawProvider !== "string" || rawProvider.trim().toLowerCase() !== expectedProvider) {
    return fail("invalid_sign_in", `signIn.provider must be "${expectedProvider}" for harness "${params.harness}".`);
  }
  const rawHome = own(checked.record, "home");
  let home: string | undefined;
  if (rawHome !== undefined) {
    if (!isMachineSignInHome(rawHome)) {
      return fail("invalid_sign_in", "signIn.home must be a valid machine sign-in home folder name.");
    }
    home = rawHome;
  }
  const rawProfileId = own(checked.record, "profileId");
  if (typeof rawProfileId !== "string" || !rawProfileId.trim()) {
    return fail("invalid_sign_in", "signIn.profileId must be a non-empty machine sign-in profile id.");
  }
  const profileId = rawProfileId.trim();
  if (isVirtualAccountProfileId(profileId)) {
    return fail("invalid_sign_in", "signIn.profileId must reference a machine sign-in store, never a routed account.");
  }
  const parsedTarget = machineSignInTargetOfProfile(profileId, expectedProvider);
  if (!parsedTarget) {
    return fail("invalid_sign_in", `signIn.profileId "${profileId}" is not a valid machine sign-in reference.`);
  }
  if (parsedTarget.nodeId !== params.place.nodeId) {
    return fail(
      "sign_in_conflict",
      `signIn.profileId node "${parsedTarget.nodeId}" does not match sidekick place node "${params.place.nodeId}".`,
    );
  }
  if ((parsedTarget.home ?? undefined) !== home) {
    return fail("sign_in_conflict", "signIn.profileId home does not match signIn.home.");
  }
  const canonicalProfileId = machineSignInProfileId(params.place.nodeId, expectedProvider, home);
  if (profileId !== canonicalProfileId) {
    return fail("sign_in_conflict", `signIn.profileId must be canonical "${canonicalProfileId}".`);
  }
  const rawExpectedEmail = own(checked.record, "expectedEmail");
  if (
    rawExpectedEmail !== undefined &&
    (typeof rawExpectedEmail !== "string" ||
      rawExpectedEmail.length > MAX_EXPECTED_EMAIL ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(rawExpectedEmail))
  ) {
    return fail("invalid_sign_in", "signIn.expectedEmail must be one email address.");
  }
  return {
    ok: true,
    signIn: {
      provider: expectedProvider,
      profileId: canonicalProfileId,
      ...(home !== undefined ? { home } : {}),
      ...(rawExpectedEmail !== undefined ? { expectedEmail: rawExpectedEmail } : {}),
    },
  };
}

/** Validate and normalize an unknown or persisted session target value. Never throws. */
export function parseSessionTarget(raw: unknown): SessionTargetValidationResult {
  if (!isPlainRecord(raw)) {
    return fail("invalid_target", "Session target must be a plain object.");
  }
  const kind = own(raw, "kind");
  if (kind !== "native" && kind !== "harness") {
    return fail("invalid_kind", 'Session target kind must be "native" or "harness".');
  }
  const checked = assertAllowedKeys(
    raw,
    kind === "native" ? "native session target" : "harness session target",
    kind === "native" ? NATIVE_TARGET_KEYS : HARNESS_TARGET_KEYS,
  );
  if (!checked.ok) {
    return checked;
  }
  const version = own(checked.record, "version");
  if (version !== SESSION_TARGET_VERSION) {
    return fail("unsupported_version", `Unsupported session target version: ${String(version)}.`);
  }
  const keyResult = canonicalSessionKey(own(checked.record, "sessionKey"));
  if (!keyResult.ok) {
    return keyResult;
  }
  const agentResult = parseBoundAgentId(own(checked.record, "agentId"), keyResult.keyAgentId);
  if (!agentResult.ok) {
    return agentResult;
  }
  const recordedAtResult = parseRecordedAt(own(checked.record, "recordedAt"));
  if (!recordedAtResult.ok) {
    return recordedAtResult;
  }

  if (kind === "native") {
    const harness = own(checked.record, "harness");
    if (harness !== NATIVE_SESSION_HARNESS) {
      return fail("invalid_harness", `Native session target harness must be "${NATIVE_SESSION_HARNESS}".`);
    }
    if (isAcpSessionKey(keyResult.sessionKey)) {
      return fail("session_key_conflict", "Native Arc session target cannot bind an ACP session key.");
    }
    const target: NativeSessionTarget = {
      version: SESSION_TARGET_VERSION,
      sessionKey: keyResult.sessionKey,
      agentId: agentResult.agentId,
      kind: "native",
      harness: NATIVE_SESSION_HARNESS,
      recordedAt: recordedAtResult.recordedAt,
    };
    return { ok: true, target };
  }

  const rawHarness = own(checked.record, "harness");
  if (!isHarnessId(rawHarness)) {
    return fail("invalid_harness", `Unsupported external harness "${String(rawHarness)}".`);
  }
  const placeResult = parsePlaceRef(own(checked.record, "place"));
  if (!placeResult.ok) {
    return placeResult;
  }
  const rawSignIn = own(checked.record, "signIn");

  if (isMachineSignedInHarness(rawHarness)) {
    if (placeResult.place.kind !== "sidekick") {
      return fail(
        "place_conflict",
        `Machine-signed-in harness "${rawHarness}" must run on a paired sidekick computer, not the gateway.`,
      );
    }
    if (rawSignIn === undefined) {
      return fail("missing_sign_in", `Machine-signed-in harness "${rawHarness}" requires a fixed sign-in reference.`);
    }
    const signInResult = parseSignInRef({
      raw: rawSignIn,
      harness: rawHarness,
      place: placeResult.place,
    });
    if (!signInResult.ok) {
      return signInResult;
    }
    const target: HarnessSessionTarget = {
      version: SESSION_TARGET_VERSION,
      sessionKey: keyResult.sessionKey,
      agentId: agentResult.agentId,
      kind: "harness",
      harness: rawHarness,
      place: placeResult.place,
      signIn: signInResult.signIn,
      recordedAt: recordedAtResult.recordedAt,
    };
    return { ok: true, target };
  }

  if (isEndpointRoutedHarness(rawHarness)) {
    if (rawSignIn !== undefined) {
      return fail(
        "sign_in_conflict",
        `Endpoint-routed harness "${rawHarness}" cannot carry a fixed machine sign-in reference.`,
      );
    }
    const target: HarnessSessionTarget = {
      version: SESSION_TARGET_VERSION,
      sessionKey: keyResult.sessionKey,
      agentId: agentResult.agentId,
      kind: "harness",
      harness: rawHarness,
      place: placeResult.place,
      recordedAt: recordedAtResult.recordedAt,
    };
    return { ok: true, target };
  }

  return fail("invalid_harness", `Harness "${rawHarness}" has an unsupported transport mode.`);
}

/**
 * Construct and validate a trusted runtime-created `SessionTarget`.
 *
 * Derives `agentId` from `sessionKey` when omitted (validating equality when provided) and derives
 * `signIn.provider` / `signIn.profileId` for machine-signed-in harnesses while rejecting any
 * conflicting or unsupported fields.
 */
export function createSessionTarget(input: SessionTargetCreateInput): SessionTargetValidationResult {
  if (!isPlainRecord(input)) {
    return fail("invalid_target", "Session target input must be a plain object.");
  }
  const kind = own(input, "kind");
  if (kind !== "native" && kind !== "harness") {
    return fail("invalid_kind", 'Session target kind must be "native" or "harness".');
  }
  const checked = assertAllowedKeys(
    input,
    kind === "native" ? "native session target input" : "harness session target input",
    kind === "native" ? CREATE_NATIVE_KEYS : CREATE_HARNESS_KEYS,
  );
  if (!checked.ok) {
    return checked;
  }
  const keyResult = canonicalSessionKey(own(checked.record, "sessionKey"));
  if (!keyResult.ok) {
    return keyResult;
  }
  const rawAgentId = own(checked.record, "agentId");
  const agentId = rawAgentId === undefined ? keyResult.keyAgentId : rawAgentId;
  const rawRecordedAt = own(checked.record, "recordedAt");
  const recordedAt = rawRecordedAt === undefined ? Date.now() : rawRecordedAt;

  if (kind === "native") {
    const rawHarness = own(checked.record, "harness");
    return parseSessionTarget({
      version: SESSION_TARGET_VERSION,
      sessionKey: keyResult.sessionKey,
      agentId,
      kind: "native",
      harness: rawHarness === undefined ? NATIVE_SESSION_HARNESS : rawHarness,
      recordedAt,
    });
  }

  const rawHarness = own(checked.record, "harness");
  const rawPlace = own(checked.record, "place");
  const rawSignIn = own(checked.record, "signIn");
  let signInCandidate: unknown = rawSignIn;

  if (isHarnessId(rawHarness) && isMachineSignedInHarness(rawHarness)) {
    const placeResult = parsePlaceRef(rawPlace);
    if (!placeResult.ok) {
      return placeResult;
    }
    if (placeResult.place.kind !== "sidekick") {
      return fail(
        "place_conflict",
        `Machine-signed-in harness "${rawHarness}" must run on a paired sidekick computer, not the gateway.`,
      );
    }
    if (rawSignIn === undefined) {
      return fail("missing_sign_in", `Machine-signed-in harness "${rawHarness}" requires a fixed sign-in reference.`);
    }
    const checkedSignIn = assertAllowedKeys(rawSignIn, "signIn", SIGN_IN_KEYS);
    if (!checkedSignIn.ok) {
      return checkedSignIn;
    }
    const expectedProvider = ownSignInProviderOf(rawHarness);
    if (!expectedProvider) {
      return fail("invalid_sign_in", `Harness "${rawHarness}" has no machine sign-in provider.`);
    }
    const rawHome = own(checkedSignIn.record, "home");
    if (rawHome !== undefined && !isMachineSignInHome(rawHome)) {
      return fail("invalid_sign_in", "signIn.home must be a valid machine sign-in home folder name.");
    }
    const provider = own(checkedSignIn.record, "provider") ?? expectedProvider;
    const profileId =
      own(checkedSignIn.record, "profileId") ??
      machineSignInProfileId(placeResult.place.nodeId, expectedProvider, rawHome);
    const rawExpectedEmail = own(checkedSignIn.record, "expectedEmail");
    signInCandidate = {
      provider,
      profileId,
      ...(rawHome !== undefined ? { home: rawHome } : {}),
      ...(rawExpectedEmail !== undefined ? { expectedEmail: rawExpectedEmail } : {}),
    };
  }

  return parseSessionTarget({
    version: SESSION_TARGET_VERSION,
    sessionKey: keyResult.sessionKey,
    agentId,
    kind: "harness",
    harness: rawHarness,
    place: rawPlace,
    ...(signInCandidate !== undefined ? { signIn: signInCandidate } : {}),
    recordedAt,
  });
}

function samePlace(left: PlaceRef, right: PlaceRef): boolean {
  if (left.kind !== right.kind) {
    return false;
  }
  if (left.kind === "gateway") {
    return true;
  }
  return right.kind === "sidekick" && left.nodeId === right.nodeId;
}

function sameSignIn(left: SessionTargetSignInRef | undefined, right: SessionTargetSignInRef | undefined): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  // The identity snapshot (`expectedEmail`) is not where the session runs: a restart's rebuilt target keeps the one
  // recorded at the first start rather than conflicting with it.
  return left.provider === right.provider && left.profileId === right.profileId && left.home === right.home;
}

/** Semantic equality of two session targets, ignoring `recordedAt` and sidekick display name so idempotent retries match cleanly. */
export function isSameSessionTarget(left: SessionTarget, right: SessionTarget): boolean {
  if (
    left.version !== right.version ||
    left.sessionKey !== right.sessionKey ||
    left.agentId !== right.agentId ||
    left.kind !== right.kind ||
    left.harness !== right.harness
  ) {
    return false;
  }
  if (left.kind === "native") {
    return true;
  }
  return right.kind === "harness" && samePlace(left.place, right.place) && sameSignIn(left.signIn, right.signIn);
}

/** Verify a harness session target is consistent with an existing decoded `HarnessHandleState`. */
export function sessionTargetMatchesHandle(
  target: HarnessSessionTarget,
  handle: HarnessHandleState,
): SessionTargetHandleMatchResult {
  if (handle.name.trim().toLowerCase() !== target.sessionKey) {
    return {
      ok: false,
      code: "handle_conflict",
      error: `Harness handle session key "${handle.name}" does not match target "${target.sessionKey}".`,
    };
  }
  if (handle.agent.trim().toLowerCase() !== target.harness) {
    return {
      ok: false,
      code: "handle_conflict",
      error: `Harness handle agent "${handle.agent}" does not match target harness "${target.harness}".`,
    };
  }
  if (target.place.kind === "gateway") {
    if (handle.computer !== undefined) {
      return {
        ok: false,
        code: "handle_conflict",
        error: "Gateway harness target conflicts with a sidekick computer handle.",
      };
    }
    return { ok: true };
  }
  if (!handle.computer) {
    return {
      ok: false,
      code: "handle_conflict",
      error: "Sidekick harness target conflicts with a gateway handle that has no computer.",
    };
  }
  if (handle.computer.nodeId !== target.place.nodeId) {
    return {
      ok: false,
      code: "handle_conflict",
      error: `Harness handle computer node "${handle.computer.nodeId}" does not match target node "${target.place.nodeId}".`,
    };
  }
  if ((handle.computer.home ?? undefined) !== (target.signIn?.home ?? undefined)) {
    return {
      ok: false,
      code: "handle_conflict",
      error: "Harness handle sign-in home does not match session target sign-in home.",
    };
  }
  return { ok: true };
}

function validateTargetAgainstAcpMeta(target: SessionTarget, acp: SessionAcpMeta | undefined): Err | null {
  if (target.kind === "native") {
    if (acp !== undefined) {
      return fail("acp_metadata_conflict", "Native Arc session target conflicts with existing ACP session metadata.");
    }
    return null;
  }
  if (!acp) {
    return null;
  }
  const acpAgent = typeof acp.agent === "string" ? acp.agent.trim().toLowerCase() : "";
  if (acpAgent !== target.harness) {
    return fail(
      "acp_metadata_conflict",
      `Session ACP metadata agent "${acpAgent || "unknown"}" conflicts with target harness "${target.harness}".`,
    );
  }
  if (typeof acp.runtimeSessionName === "string" && acp.runtimeSessionName.trim()) {
    const handle = decodeHarnessHandle(acp.runtimeSessionName);
    if (handle) {
      const handleMatch = sessionTargetMatchesHandle(target, handle);
      if (!handleMatch.ok) {
        return handleMatch;
      }
    }
  }
  return null;
}

export type SessionTargetEntryView = Pick<SessionEntry, "sessionId" | "acp" | "sessionTarget">;

/**
 * Validate a candidate `SessionTarget` against its session key and existing `SessionEntry` metadata.
 * Rejects cross-session binding, conflicting `SessionAcpMeta`/`HarnessHandleState`, corrupt existing
 * targets, and any attempt to switch a live session to a different target.
 */
export function validateSessionTargetForEntry(params: {
  sessionKey: string;
  target: unknown;
  entry?: SessionTargetEntryView;
}): SessionTargetValidationResult {
  const keyResult = canonicalSessionKey(params.sessionKey);
  if (!keyResult.ok) {
    return keyResult;
  }
  const parsed = parseSessionTarget(params.target);
  if (!parsed.ok) {
    return parsed;
  }
  if (parsed.target.sessionKey !== keyResult.sessionKey) {
    return fail(
      "session_key_mismatch",
      `Session target sessionKey "${parsed.target.sessionKey}" does not match "${keyResult.sessionKey}".`,
    );
  }
  const acpError = validateTargetAgainstAcpMeta(parsed.target, params.entry?.acp);
  if (acpError) {
    return acpError;
  }
  if (params.entry?.sessionTarget !== undefined) {
    const existing = parseSessionTarget(params.entry.sessionTarget);
    if (!existing.ok) {
      return fail("existing_target_invalid", `Existing stored session target is invalid: ${existing.error}`);
    }
    if (existing.target.sessionKey !== keyResult.sessionKey) {
      return fail(
        "existing_target_invalid",
        `Existing stored session target belongs to "${existing.target.sessionKey}", not "${keyResult.sessionKey}".`,
      );
    }
    const existingAcpError = validateTargetAgainstAcpMeta(existing.target, params.entry.acp);
    if (existingAcpError) {
      return fail(
        "existing_target_invalid",
        `Existing stored session target conflicts with ACP metadata: ${existingAcpError.error}`,
      );
    }
    if (!isSameSessionTarget(existing.target, parsed.target)) {
      return fail(
        "target_conflict",
        "Session already has a different execution target; a different target requires a new session.",
      );
    }
  }
  return parsed;
}

/**
 * Read and validate `entry.sessionTarget` for `sessionKey`.
 *
 * Returns `{ status: "absent" }` when `entry` or `entry.sessionTarget` is absent so legacy sessions
 * preserve all existing semantics unchanged. Fails closed (`status: "invalid"`) on malformed or
 * conflicting stored targets.
 */
export function readSessionTarget(params: {
  sessionKey: string;
  entry: SessionTargetEntryView | undefined;
}): SessionTargetReadResult {
  if (!params.entry || params.entry.sessionTarget === undefined) {
    return { status: "absent" };
  }
  const keyResult = canonicalSessionKey(params.sessionKey);
  if (!keyResult.ok) {
    return { status: "invalid", code: keyResult.code, error: keyResult.error };
  }
  const parsed = parseSessionTarget(params.entry.sessionTarget);
  if (!parsed.ok) {
    return { status: "invalid", code: parsed.code, error: parsed.error };
  }
  if (parsed.target.sessionKey !== keyResult.sessionKey) {
    return {
      status: "invalid",
      code: "session_key_mismatch",
      error: `Stored session target sessionKey "${parsed.target.sessionKey}" does not match "${keyResult.sessionKey}".`,
    };
  }
  const acpError = validateTargetAgainstAcpMeta(parsed.target, params.entry.acp);
  if (acpError) {
    return { status: "invalid", code: acpError.code, error: acpError.error };
  }
  return { status: "valid", target: parsed.target };
}
