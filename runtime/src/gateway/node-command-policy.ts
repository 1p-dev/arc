import type { PlayerOneConfig } from "../config/config.js";
import { NODE_SYSTEM_NOTIFY_COMMAND, NODE_SYSTEM_RUN_COMMANDS } from "../infra/node-commands.js";
import {
  SIDEKICK_BROWSER_VERBS,
  SIDEKICK_DESKTOP_PLATFORMS,
  SIDEKICK_VERBS,
  type SidekickDesktopPlatform,
} from "../infra/sidekick-contract.js";
import { normalizeDeviceMetadataForPolicy } from "./device-metadata-normalization.js";
import type { NodeSession } from "./node-registry.js";

// The canvas HOST verbs. `canvas.a2ui.push`, `canvas.a2ui.pushJSONL` and
// `canvas.a2ui.reset` were here until 2026-08-30: they pushed declarative UI
// into a page the runtime served at /__player_one__/a2ui, and that bundle and
// route are gone (operator ruling, "we dont use canvas"). A node that still
// implements them is refused by name -- "command not allowlisted" -- rather
// than being sent to a renderer that no longer exists. An operator who still
// wants them can put them back through gateway.nodes.allowCommands.
const CANVAS_COMMANDS = ["canvas.present", "canvas.hide", "canvas.navigate", "canvas.eval", "canvas.snapshot"];

const CAMERA_COMMANDS = ["camera.list"];
const CAMERA_DANGEROUS_COMMANDS = ["camera.snap", "camera.clip"];

const SCREEN_DANGEROUS_COMMANDS = ["screen.record"];

const LOCATION_COMMANDS = ["location.get"];

const DEVICE_COMMANDS = ["device.info", "device.status"];

const CONTACTS_COMMANDS = ["contacts.search"];
const CONTACTS_DANGEROUS_COMMANDS = ["contacts.add"];

const CALENDAR_COMMANDS = ["calendar.events"];
const CALENDAR_DANGEROUS_COMMANDS = ["calendar.add"];

const REMINDERS_COMMANDS = ["reminders.list"];
const REMINDERS_DANGEROUS_COMMANDS = ["reminders.add"];

const PHOTOS_COMMANDS = ["photos.latest"];

// What a phone answers (Sidekick Mobile phase 8, decided 2026-11-27, widened
// 2026-11-28): photos (the latest, or one the person picks), a document the
// person picks, the location once, the calendar's upcoming events, a new photo
// the person takes, contacts matching a query that the person picks, the open
// reminders and a new one the person confirms, the clipboard's text once the
// person has seen it, and places the person agrees to have watched. Nothing
// else: messages, the call log, motion, notifications, a silent camera snap and
// the canvas stay refused on a phone, whatever an app declares. Each of these
// is still refused by the phone itself until the person allows that kind there
// (Off by default, Ask every time, Allowed), and the writes (a reminder, a
// watched place) and the clipboard are shown to the person every time whatever
// they chose, so the gateway lists the most a phone may be asked and the phone
// decides. A phone's new reminder is `reminders.propose`, not `reminders.add`:
// the agent proposes and the person adds it, whereas `reminders.add` (a Mac
// node writing unattended) stays on the dangerous list and in the deny list a
// setup writes. A phone without a kind (reminders and places on Android) declares
// no command for it, and `isNodeCommandAllowed` refuses what is not declared.
// An operator can still add a verb through gateway.nodes.allowCommands.
export const PHONE_NODE_COMMANDS = [
  ...PHOTOS_COMMANDS,
  "photos.pick",
  "documents.pick",
  ...LOCATION_COMMANDS,
  ...CALENDAR_COMMANDS,
  "camera.take",
  "contacts.pick",
  ...REMINDERS_COMMANDS,
  "reminders.propose",
  "clipboard.read",
  "place.watch",
  "place.list",
  "place.unwatch",
] as const;

const MOTION_COMMANDS = ["motion.activity", "motion.pedometer"];

const SMS_DANGEROUS_COMMANDS = ["sms.send"];

// A desktop node may implement either exec shape. Allowlisting both costs
// nothing, because `isNodeCommandAllowed` still requires the node to have
// declared the command in its connect frame: a headless node host that only
// speaks `system.run` cannot be sent `shell.run` by this list alone.
//
// `SIDEKICK_VERBS` is every verb a Sidekick companion serves, taken from
// `infra/sidekick-contract.ts` rather than listed again here. This gate is one of
// the five that contract covers, and it is the one that refuses by name.
const SYSTEM_COMMANDS = [
  ...NODE_SYSTEM_RUN_COMMANDS,
  ...SIDEKICK_VERBS,
  NODE_SYSTEM_NOTIFY_COMMAND,
  ...SIDEKICK_BROWSER_VERBS,
];
const UNKNOWN_PLATFORM_COMMANDS = [
  ...CANVAS_COMMANDS,
  ...CAMERA_COMMANDS,
  ...LOCATION_COMMANDS,
  NODE_SYSTEM_NOTIFY_COMMAND,
];

// "High risk" node commands. These can be enabled by explicitly adding them to
// `gateway.nodes.allowCommands` (and ensuring they're not blocked by denyCommands).
export const DEFAULT_DANGEROUS_NODE_COMMANDS = [
  ...CAMERA_DANGEROUS_COMMANDS,
  ...SCREEN_DANGEROUS_COMMANDS,
  ...CONTACTS_DANGEROUS_COMMANDS,
  ...CALENDAR_DANGEROUS_COMMANDS,
  ...REMINDERS_DANGEROUS_COMMANDS,
  ...SMS_DANGEROUS_COMMANDS,
];

export type PlatformId = SidekickDesktopPlatform | "ios" | "android" | "unknown";

// Every desktop platform gets the host exec set, derived from the contract's
// own list rather than written out per platform: the gate that failed on
// 2026-09-06 was a verb present for one desktop and missing for another, and
// there is no such thing as a Sidekick verb that only Windows may be sent. A
// platform that needs more (macOS, below) adds to this, never replaces it.
//
// Operator ruling, 2026-09-06: on a desktop computer every node tool is enabled
// at the gateway, the dangerous screen and camera verbs included. The person's
// own Sidekick companion is the gate, through the mode and the ticks they
// chose on its connection page (Off admits nothing, Observe only the options
// that read, Change things all of them), and a headless node host only ever
// receives what it declared. Phones get only the phone kinds above, and the
// person's choice per kind on the phone is the gate there.
const DESKTOP_DANGEROUS_COMMANDS = [...SCREEN_DANGEROUS_COMMANDS, ...CAMERA_DANGEROUS_COMMANDS];
const DESKTOP_DEFAULTS = Object.fromEntries(
  SIDEKICK_DESKTOP_PLATFORMS.map((id) => [id, [...SYSTEM_COMMANDS, ...DESKTOP_DANGEROUS_COMMANDS]]),
) as Record<SidekickDesktopPlatform, string[]>;

const PLATFORM_DEFAULTS: Record<PlatformId, string[]> = {
  ...DESKTOP_DEFAULTS,
  ios: [...PHONE_NODE_COMMANDS],
  android: [...PHONE_NODE_COMMANDS],
  macos: [
    ...CANVAS_COMMANDS,
    ...CAMERA_COMMANDS,
    ...LOCATION_COMMANDS,
    ...DEVICE_COMMANDS,
    ...CONTACTS_COMMANDS,
    ...CALENDAR_COMMANDS,
    ...REMINDERS_COMMANDS,
    ...PHOTOS_COMMANDS,
    ...MOTION_COMMANDS,
    // The desktop set, never a private copy of it: a Sidekick verb that reaches
    // Windows and Linux reaches a Mac too.
    ...DESKTOP_DEFAULTS.macos,
  ],
  // Fail-safe: unknown metadata should not receive host exec defaults.
  unknown: [...UNKNOWN_PLATFORM_COMMANDS],
};

const PLATFORM_PREFIX_RULES: ReadonlyArray<{
  id: Exclude<PlatformId, "unknown">;
  prefixes: readonly string[];
}> = [
  { id: "ios", prefixes: ["ios"] },
  { id: "android", prefixes: ["android"] },
  { id: "macos", prefixes: ["mac", "darwin"] },
  { id: "windows", prefixes: ["win"] },
  { id: "linux", prefixes: ["linux"] },
] as const;

const DEVICE_FAMILY_TOKEN_RULES: ReadonlyArray<{
  id: Exclude<PlatformId, "unknown">;
  tokens: readonly string[];
}> = [
  { id: "ios", tokens: ["iphone", "ipad", "ios"] },
  { id: "android", tokens: ["android"] },
  { id: "macos", tokens: ["mac"] },
  { id: "windows", tokens: ["windows"] },
  { id: "linux", tokens: ["linux"] },
] as const;

function resolvePlatformIdByPrefix(value: string): Exclude<PlatformId, "unknown"> | undefined {
  for (const rule of PLATFORM_PREFIX_RULES) {
    if (rule.prefixes.some((prefix) => value.startsWith(prefix))) {
      return rule.id;
    }
  }
  return undefined;
}

function resolvePlatformIdByDeviceFamily(value: string): Exclude<PlatformId, "unknown"> | undefined {
  for (const rule of DEVICE_FAMILY_TOKEN_RULES) {
    if (rule.tokens.some((token) => value.includes(token))) {
      return rule.id;
    }
  }
  return undefined;
}

export function normalizePlatformId(platform?: string, deviceFamily?: string): PlatformId {
  const raw = normalizeDeviceMetadataForPolicy(platform);
  const byPlatform = resolvePlatformIdByPrefix(raw);
  if (byPlatform) {
    return byPlatform;
  }
  const family = normalizeDeviceMetadataForPolicy(deviceFamily);
  const byFamily = resolvePlatformIdByDeviceFamily(family);
  return byFamily ?? "unknown";
}

export function resolveNodeCommandAllowlist(
  cfg: PlayerOneConfig,
  node?: Pick<NodeSession, "platform" | "deviceFamily">,
): Set<string> {
  const platformId = normalizePlatformId(node?.platform, node?.deviceFamily);
  const base = PLATFORM_DEFAULTS[platformId] ?? PLATFORM_DEFAULTS.unknown;
  const extra = cfg.gateway?.nodes?.allowCommands ?? [];
  const deny = new Set(cfg.gateway?.nodes?.denyCommands ?? []);
  const allow = new Set([...base, ...extra].map((cmd) => cmd.trim()).filter(Boolean));
  for (const blocked of deny) {
    const trimmed = blocked.trim();
    if (trimmed) {
      allow.delete(trimmed);
    }
  }
  return allow;
}

export function isNodeCommandAllowed(params: {
  command: string;
  declaredCommands?: string[];
  allowlist: Set<string>;
}): { ok: true } | { ok: false; reason: string } {
  const command = params.command.trim();
  if (!command) {
    return { ok: false, reason: "command required" };
  }
  if (!params.allowlist.has(command)) {
    return { ok: false, reason: "command not allowlisted" };
  }
  if (Array.isArray(params.declaredCommands) && params.declaredCommands.length > 0) {
    if (!params.declaredCommands.includes(command)) {
      return { ok: false, reason: "command not declared by node" };
    }
  } else {
    return { ok: false, reason: "node did not declare commands" };
  }
  return { ok: true };
}
