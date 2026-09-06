/**
 * The Easy Rider contract: the one place that says what a companion is, what it
 * may be sent, and what it may call.
 *
 * Five gates decide whether a Rider verb reaches the user's computer, each
 * maintained separately, and every one of them used to carry its own copy of
 * these facts. A verb added in one place and forgotten in another does not read
 * as a missing allowlist entry: it reads as a Rider bug. Five of them were hit
 * one at a time in a week, ending with `node command not allowed: "screen.record"
 * is not in the allowlist for platform "win32"`.
 *
 * The gates, and the file that owns each:
 *
 * 1. connect schema -- `gateway/protocol/schema/frames.ts` (`ConnectParamsSchema`,
 *    compiled as `validateConnectParams`), which is closed to extra fields.
 * 2. node role methods -- `gateway/method-scopes.ts` and `gateway/role-policy.ts`.
 * 3. per-platform node commands -- `gateway/node-command-policy.ts`.
 * 4. exec host routing -- `agents/bash-tools.exec-host-routing.ts`.
 * 5. the Vault node guard -- `agents/bash-tools.exec-node-shell-vault.ts`.
 *
 * `gateway/rider-contract.test.ts` holds all five against this file, on every
 * desktop platform, and names the gate in each failure so the message says which
 * one to fix.
 *
 * The companion side of the same contract is `core/crates/mode/src/lib.rs` in the
 * easy-rider repository (`ADVERTISED_COMMANDS`, `ModeGate::required_mode`,
 * `CAP_VAULT_SUBSTITUTE`, `MODE_CAP_PREFIX`), pinned against a literal copy of
 * these lists by `core/crates/core/tests/contract.rs`. Both sides change
 * together: this file is not the gateway's private view of Rider, it is the
 * agreement.
 */

/**
 * The access modes, in the order the companion's connection page lists them.
 *
 * `advanced` is the per-connection checklist (see `planning/easy-rider/PLAN.md`
 * section 6): the person ticks the tools rather than taking a preset, so it sits
 * between Control and Full access and is the only mode whose set of tools is not
 * fixed by its name. Which ones are ticked rides in the `rider.tool:` caps.
 */
export const RIDER_MODES = ["off", "observe", "control", "advanced", "full-access"] as const;
export type RiderMode = (typeof RIDER_MODES)[number];

/**
 * The verbs each mode admits, and the whole set of verbs a companion serves.
 *
 * A mode admits everything the modes below it admit: Control and Full access can
 * observe, and Off admits nothing. That inheritance lives in the companion's
 * gate; these lists are the verbs each mode ADDS.
 *
 * The connect frame's `commands` cannot change while a connection is open, so a
 * companion advertises every verb whatever mode it is in and its local gate does
 * the refusing. The gateway allowlist therefore says only that a desktop
 * platform may be sent a verb at all, never that it will run.
 */
export const RIDER_VERBS_BY_MODE = {
  off: [],
  observe: ["screen.displays", "screen.capture", "windows.list"],
  // `input.drag` is the one Control verb with no background route: a drawing, a
  // slider and anything on a canvas are pointer movement, which the
  // accessibility layer cannot describe and cannot deliver. It runs in the
  // foreground or it does not run, and the companion asks its owner first.
  control: ["ui.snapshot", "ui.verify", "input.click", "input.type", "input.key", "input.scroll", "input.drag"],
  // Files: admissible in Advanced access when a grant covers the path, and in
  // Full access, which inherits it the way every mode inherits the ones below.
  // The roots themselves live on the companion and it enforces them; the
  // gateway only ever learns which folders were granted, from the caps below.
  advanced: ["fs.list", "fs.stat", "fs.read", "fs.write"],
  fullAccess: ["shell.run", "shell.close"],
} as const satisfies Record<string, readonly string[]>;

export type RiderVerbModeKey = keyof typeof RIDER_VERBS_BY_MODE;

/** The wire spelling of each key above, as it travels in the mode capability. */
export const RIDER_VERB_MODE_WIRE = {
  off: "off",
  observe: "observe",
  control: "control",
  advanced: "advanced",
  fullAccess: "full-access",
} as const satisfies Record<RiderVerbModeKey, RiderMode>;

/**
 * Every verb a companion serves. This is what its connect frame advertises, and
 * what the gateway's per-platform allowlist must carry on a desktop.
 */
export const RIDER_VERBS = [
  ...RIDER_VERBS_BY_MODE.observe,
  ...RIDER_VERBS_BY_MODE.control,
  ...RIDER_VERBS_BY_MODE.advanced,
  ...RIDER_VERBS_BY_MODE.fullAccess,
] as const;

/** The capability that admits Vault substitution on the companion. */
export const RIDER_VAULT_SUBSTITUTE_CAP = "vault.substitute";

/**
 * The mode rides in `caps` because the connect schema is closed to extra fields
 * and there is no node metadata method: `rider.mode:full-access`.
 */
export const RIDER_MODE_CAP_PREFIX = "rider.mode:";

/**
 * The tools an Advanced access connection can have ticked, in the order the
 * checklist and the standing line render them.
 *
 * A preset mode says what it admits by its name; Advanced access does not, so
 * the companion reports the ticked set as `rider.tool:screen`,
 * `rider.tool:act`, `rider.tool:shell` and `rider.tool:files`. Without them the
 * agent would read `Advanced access` and know nothing about what it may do,
 * which is exactly the guessing the standing line exists to stop.
 */
export const RIDER_TOOLS = ["screen", "act", "shell", "files"] as const;
export type RiderTool = (typeof RIDER_TOOLS)[number];
export const RIDER_TOOL_CAP_PREFIX = "rider.tool:";

/**
 * A granted folder, as `rider.files:<r|rw>:<folder name>`.
 *
 * The companion advertises its grants so the standing line can read
 * `files (Documents rw, Projects r)` without a round trip. The name is the
 * folder's display name, never its path: the path is the person's own directory
 * layout and belongs on their computer, and the gateway has no use for it.
 *
 * These caps are informational, like the mode. The companion resolves every
 * path to its real location and checks it against the roots itself, and its
 * refusal is the authoritative answer when the caps and reality disagree.
 */
export const RIDER_FILES_CAP_PREFIX = "rider.files:";
export const RIDER_FILE_ACCESS = ["r", "rw"] as const;
export type RiderFileAccess = (typeof RIDER_FILE_ACCESS)[number];

/** What a companion declares itself to be. It cannot ask to be anything else. */
export const RIDER_CLIENT = {
  id: "node-host",
  mode: "node",
  role: "node",
} as const;

/**
 * The gateway methods a companion calls, so the node role must allow them.
 *
 * Enumerated from the Rider core's own request sites: `node.invoke.result`
 * (`core/crates/gateway/src/handle.rs`), `node.event`
 * (`core/crates/dispatch/src/events.rs`) and `instance.overview`
 * (`core/crates/instance/src/tracker.rs`, which draws the Connections page).
 * `connect` is the handshake rather than a method and is not role-checked here.
 *
 * `instance.overview` is dual-role, not node-only: the web client calls it as an
 * operator for the same header. Anything a companion needs must be in one of
 * those two sets, never in the operator-only remainder.
 */
export const RIDER_GATEWAY_METHODS = [
  "node.invoke.result",
  "node.event",
  "instance.overview",
  "node.unpair.self",
] as const;

/**
 * What `tools.exec.nodeHost` means when nobody has set it.
 *
 * Gate 4's half of the agreement: an explicit `host: "node"` reaches the user's
 * own computer whatever `tools.exec.host` is, because a paired Easy Rider
 * computer is their opt-in and its local access-mode gate is the boundary. It
 * lives here rather than as a `??` at the one call site so the contract test
 * asserts the DEFAULT admits the node, not a policy someone handed it.
 */
export type RiderNodeHostPolicy = "allow" | "deny";
export const RIDER_DEFAULT_NODE_HOST_POLICY: RiderNodeHostPolicy = "allow";

/**
 * The platforms a companion runs on, in the node command policy's own spelling.
 *
 * Phones and unknown metadata are deliberately not here: a node whose platform
 * the gateway cannot place gets no host exec defaults.
 */
export const RIDER_DESKTOP_PLATFORMS = ["windows", "macos", "linux"] as const;
export type RiderDesktopPlatform = (typeof RIDER_DESKTOP_PLATFORMS)[number];

/**
 * What each desktop platform calls itself in the connect frame.
 *
 * The companion reports `process.platform`'s spelling on purpose (its
 * `default_platform()` maps macOS to `darwin` and Windows to `win32`), because a
 * device that re-signs under a different platform string fails signature
 * verification.
 */
export const RIDER_DESKTOP_PLATFORM_WIRE_NAMES = {
  windows: "win32",
  macos: "darwin",
  linux: "linux",
} as const satisfies Record<RiderDesktopPlatform, string>;
