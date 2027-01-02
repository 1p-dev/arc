import { sanitizeForPromptLiteral } from "../agents/sanitize-for-prompt.js";
import type { DeviceSurface } from "../infra/device-sign-in-method.js";
import { isSidekickBrowserSurfaceNode } from "../infra/sidekick-contract.js";
import { withoutControlOrInvisibleCharacters } from "../shared/text/control-characters.js";

function normalizeTrimmedMetadata(value?: string | null): string {
  if (typeof value !== "string") {
    return "";
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : "";
}

function toLowerAscii(input: string): string {
  return input.replace(/[A-Z]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 32));
}

export function normalizeDeviceMetadataForAuth(value?: string | null): string {
  const trimmed = normalizeTrimmedMetadata(value);
  if (!trimmed) {
    return "";
  }
  // Keep cross-runtime normalization deterministic (TS/Swift/Kotlin) by only
  // lowercasing ASCII metadata fields used in auth payloads.
  return toLowerAscii(trimmed);
}

export function normalizeDeviceMetadataForPolicy(value?: string | null): string {
  const trimmed = normalizeTrimmedMetadata(value);
  if (!trimmed) {
    return "";
  }
  // Policy classification should collapse Unicode confusables to stable ASCII-ish
  // tokens where possible before matching platform/family rules.
  return trimmed.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/**
 * The cap on the hardware phrase a client may claim about its own machine.
 *
 * The same 64 as `SURFACE_ENV_VALUE_MAX` in `sessions/surface-presence.ts`, and
 * for the same reason: both spellings of this fact end up on one line the model
 * reads on every turn, and the longest real example
 * (`Dell XPS 15 9530, Intel Core i7-13700H, 32 GB`) fits with room to spare.
 */
export const DEVICE_HARDWARE_MAX_CHARS = 64;

/**
 * Normalize a claimed hardware phrase to one safe line, or drop it.
 *
 * `hardware` is the one connect-frame field whose value is written into the
 * agent's prompt verbatim (operator ruling 2026-09-11: the agent should know
 * what machine it is looking at, "like an M5 Mac"). That makes it the least
 * trusted input reaching the prompt prefix, so it gets the prompt-literal strip
 * every untrusted prompt string gets (`agents/sanitize-for-prompt.ts` owns
 * that rule), then has its runs of whitespace collapsed, is trimmed, capped and
 * dropped when nothing survives.
 *
 * It never throws and never refuses: a companion that claims nonsense loses the
 * phrase, not its connection. Nothing downstream may re-derive this -- the
 * pairing record, the node registry and the standing prompt line all read what
 * this returned.
 */
export function normalizeDeviceHardware(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  // Line breaks and tabs become spaces BEFORE the prompt-literal strip, which
  // deletes rather than replaces: stripping first would weld "MacBook Air\nApple
  // M3" into one word. Everything the strip then removes -- zero-width joiners,
  // bidi marks, the rest of Cc/Cf -- carries no word boundary to lose.
  const collapsed = sanitizeForPromptLiteral(value.replace(/[\r\n\t\v\f\u2028\u2029]+/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  const capped = collapsed.slice(0, DEVICE_HARDWARE_MAX_CHARS).trim();
  return capped || undefined;
}

/** The one shape a machine id may have: a SHA-256 digest, lowercase hex. */
const DEVICE_MACHINE_ID_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Normalize a claimed machine id to the hash shape, or drop it.
 *
 * A companion sends `client.machineId`: SHA-256 of a fixed prefix and the
 * platform's own machine identifier, so the runtime learns which physical
 * computer it is talking to without ever seeing the identifier itself. Its
 * purpose is the duplicate a clean reinstall creates -- a fresh keypair on the
 * same PC, a second `WORKSTATION1` in the paired list (observed 2026-09-11).
 *
 * Only the exact shape survives: trimmed, lowercased, 64 hex characters.
 * Anything else -- a raw serial number, a truncated digest, a UUID -- is
 * dropped rather than stored, because a value that is not a hash of that
 * construction cannot be compared against the ones that are, and storing it
 * would quietly turn "same machine" into "same-looking string". Like
 * `normalizeDeviceHardware` it never throws and never refuses: a companion that
 * computes it wrongly loses the hint, not its connection.
 *
 * Advisory only. Nothing routes, gates, authorizes or auto-approves on what
 * this returns.
 */
export function normalizeDeviceMachineId(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  return DEVICE_MACHINE_ID_PATTERN.test(normalized) ? normalized : undefined;
}

/** Maximum visible characters kept for a paired device's last-connected client version. */
export const DEVICE_CLIENT_VERSION_MAX_CHARS = 64;

/**
 * Normalize a claimed client version string to a bounded single line, or drop it.
 *
 * Strips control, invisible and BiDi characters, collapses whitespace runs to
 * one space, and caps the result at `DEVICE_CLIENT_VERSION_MAX_CHARS` code points.
 */
export function normalizeDeviceClientVersion(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const collapsed = withoutControlOrInvisibleCharacters(value.replace(/[\r\n\t\v\f\u2028\u2029]+/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  const capped = Array.from(collapsed).slice(0, DEVICE_CLIENT_VERSION_MAX_CHARS).join("").trim();
  return capped || undefined;
}

/**
 * Derive a paired node's surface server-side from its role, device family and
 * capabilities. Returns undefined for non-node connections so operator sessions
 * never overwrite a paired node's recorded surface.
 */
export function resolveDeviceSurface(params: {
  role?: string;
  deviceFamily?: string;
  caps?: readonly string[];
}): DeviceSurface | undefined {
  if (params.role !== "node") {
    return undefined;
  }
  if (
    normalizeDeviceMetadataForPolicy(params.deviceFamily) === "browser" ||
    isSidekickBrowserSurfaceNode({ caps: params.caps })
  ) {
    return "browser";
  }
  return "computer";
}
