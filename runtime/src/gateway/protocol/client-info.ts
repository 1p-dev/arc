/**
 * The client ids the gateway knows: what our own clients emit and what runtime
 * code compares against.
 *
 * A client id is a wire value with a long tail. It is signed into the device
 * auth payload, recorded on the paired-device row, logged on every connect and
 * -- since the stop-caller lane -- written into a worker's prompt as the name
 * of whoever pressed stop. `connectParams.client.id` is left exactly as the
 * client sent it, because the device signature is computed over that string.
 */
import { normalizeLegacyGatewayClientId } from "../../canon/legacy-names.js";

export const GATEWAY_CLIENT_IDS = {
  WEBCHAT_UI: "webchat-ui",
  CONTROL_UI: "player-one-control-ui",
  WEBCHAT: "webchat",
  CLI: "cli",
  GATEWAY_CLIENT: "gateway-client",
  MACOS_APP: "player-one-macos",
  IOS_APP: "player-one-ios",
  ANDROID_APP: "player-one-android",
  NODE_HOST: "node-host",
  TEST: "test",
  FINGERPRINT: "fingerprint",
  PROBE: "player-one-probe",
  // An Arc app's own connection (`apps/app-credential.ts`). The runtime writes it over whatever client the connect
  // frame named, so the id is a server-side fact on that connection, never a claim.
  APP: "player-one-app",
  // A software caller authenticated through the platform-caller seam (`gateway/platform-caller.ts`). The runtime
  // writes it over whatever client the connect frame named, so it matches no operator UI, CLI, backend or node id.
  SOFTWARE: "player-one-software",
} as const;

export type GatewayClientId = (typeof GATEWAY_CLIENT_IDS)[keyof typeof GATEWAY_CLIENT_IDS];

// Back-compat naming (internal): these values are IDs, not display names.
export const GATEWAY_CLIENT_NAMES = GATEWAY_CLIENT_IDS;
export type GatewayClientName = GatewayClientId;

export const GATEWAY_CLIENT_MODES = {
  WEBCHAT: "webchat",
  CLI: "cli",
  UI: "ui",
  BACKEND: "backend",
  NODE: "node",
  PROBE: "probe",
  TEST: "test",
  APP: "app",
  SOFTWARE: "software",
} as const;

export type GatewayClientMode = (typeof GATEWAY_CLIENT_MODES)[keyof typeof GATEWAY_CLIENT_MODES];

/**
 * The display name an agent's tools connect under (`agents/tools/gateway.ts`,
 * the message tool): the runtime's own backend client, calling for a model.
 * The config writers read it to tell an agent's write from the operator's
 * (`server-methods/config.ts`): agents never change permissions.
 */
export const AGENT_TOOL_CLIENT_DISPLAY_NAME = "agent";

export type GatewayClientInfo = {
  id: GatewayClientId;
  displayName?: string;
  version: string;
  platform: string;
  deviceFamily?: string;
  modelIdentifier?: string;
  /**
   * The machine this client runs on, in one phrase somebody would recognize:
   * `MacBook Air (Mac15,12), Apple M3, 16 GB`, `Dell XPS 15 9530, Intel Core
   * i7-13700H, 32 GB`.
   *
   * The operator ruling of 2026-09-11 is that a companion should tell the
   * instance what machine it is, "like an M5 Mac", so the agent knows without
   * asking: what a computer can actually do -- hold a build, encode video, run
   * a local model -- is a fact about the hardware, and `platform` and
   * `modelIdentifier` between them do not say it. The companion composes the
   * phrase, because only the machine knows itself; the runtime never parses it.
   *
   * Descriptive, and deliberately nothing more. Unlike `platform` and
   * `deviceFamily` it is not covered by the v3 device-auth signature and not
   * pinned across reconnects, so adding memory is not a metadata upgrade that
   * forces a repair pairing. Nothing routes, gates or authorizes on it.
   *
   * It reaches the agent's prompt, so it arrives through
   * `normalizeDeviceHardware` (`gateway/device-metadata-normalization.ts`),
   * which is what caps it and keeps it to one line.
   */
  hardware?: string;
  /**
   * Which physical machine this client runs on, hashed: 64 lowercase hex
   * characters, a SHA-256 of a fixed prefix and the platform's own machine
   * identifier. The runtime never sees the raw value, and cannot recover it.
   *
   * A clean reinstall or a credential wipe gives a companion a fresh keypair,
   * so the same computer joins the paired list a second time and the operator
   * is left comparing two rows called `host.example.com` (mai, 2026-09-11). This is
   * the one field that survives that, because it is a property of the hardware
   * rather than of the install.
   *
   * Descriptive and advisory, like `hardware` and unlike `platform`: it is not
   * covered by the v3 device-auth signature, not pinned across reconnects, and
   * nothing routes, gates, authorizes or auto-approves on it. All it does is
   * let a pairing request say "this looks like a machine you already have".
   *
   * It arrives through `normalizeDeviceMachineId`
   * (`gateway/device-metadata-normalization.ts`), which is what holds it to the
   * hash shape.
   */
  machineId?: string;
  mode: GatewayClientMode;
  instanceId?: string;
};

export const GATEWAY_CLIENT_CAPS = {
  TOOL_EVENTS: "tool-events",
} as const;

export type GatewayClientCap = (typeof GATEWAY_CLIENT_CAPS)[keyof typeof GATEWAY_CLIENT_CAPS];

const GATEWAY_CLIENT_ID_SET = new Set<GatewayClientId>(Object.values(GATEWAY_CLIENT_IDS));
const GATEWAY_CLIENT_MODE_SET = new Set<GatewayClientMode>(Object.values(GATEWAY_CLIENT_MODES));

/**
 * The canon for "which client is this": a known id, trimmed and lower-cased,
 * or undefined for an unknown string. Every equality check against a
 * `GATEWAY_CLIENT_IDS` member goes through here, so an older client's id (the
 * handshake admits it, a paired-device row stores it) reads as the id it was
 * renamed to (`LEGACY_GATEWAY_CLIENT_IDS`, operator ruling 45).
 */
export function normalizeGatewayClientId(raw?: string | null): GatewayClientId | undefined {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) {
    return undefined;
  }
  const normalized = normalizeLegacyGatewayClientId(trimmed);
  return GATEWAY_CLIENT_ID_SET.has(normalized as GatewayClientId) ? (normalized as GatewayClientId) : undefined;
}

/**
 * Is this the Control UI? The origin check, the
 * webchat-mutation exemption and the auth-failure hint all turn on it, so it is
 * one predicate rather than an equality test repeated at three call sites.
 */
export function isControlUiClientId(raw?: string | null): boolean {
  return normalizeGatewayClientId(raw) === GATEWAY_CLIENT_IDS.CONTROL_UI;
}

export function normalizeGatewayClientName(raw?: string | null): GatewayClientName | undefined {
  return normalizeGatewayClientId(raw);
}

export function normalizeGatewayClientMode(raw?: string | null): GatewayClientMode | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  return GATEWAY_CLIENT_MODE_SET.has(normalized as GatewayClientMode) ? (normalized as GatewayClientMode) : undefined;
}

export function hasGatewayClientCap(caps: string[] | null | undefined, cap: GatewayClientCap): boolean {
  if (!Array.isArray(caps)) {
    return false;
  }
  return caps.includes(cap);
}
