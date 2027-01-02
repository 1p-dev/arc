import { appendSystemEntry } from "../gateway/system-entry.js";
import { detectPromptSource } from "../routing/prompt-source.js";
import { extractGatewayChannelFromSessionKey } from "../routing/session-key-channel.js";
import type { SystemEntryType } from "./system-entry.js";

/**
 * Surface presence -- the agent always knows where it is.
 *
 * One session can be live on several surfaces at once: born on a channel
 * (webchat, telegram, whatsapp, ...), viewed in the web UI, spoken over a
 * voice call, open beside the app in the site-assist panel. This module keeps
 * the LLM aware of the full set with two complementary parts
 * (private-repo/1p/plans/chat-surface/sections/03-surface-presence.md):
 *
 * 1. A standing `[Active surfaces: ...]` block rebuilt on every turn
 *    (buildSurfaceContext) and delivered on the model-bound message TAIL, not
 *    in the system prompt. Regenerated each turn from the registry, so it can
 *    never scroll out of context or be compacted away. The baseline surface is
 *    COMPUTED from the session key, not stored -- a telegram session reads
 *    "telegram" from turn 1 with zero event plumbing, and no failure in the
 *    dynamic layer can leave the model blind.
 * 2. Transition entries on the system-entry rail (recordSurfaceChange) for
 *    changes that alter the formatting contract mid-conversation. Voice's
 *    call-started/ended entries ride this writer (voice/sessions.ts). An
 *    attach entry carries the window's environment line, so the machine a
 *    person is sitting at is stated once, durably, in the transcript.
 *
 * Cache discipline (established by voice, extended by the operator ruling of
 * 2026-09-11): the skill body for a surface is never injected into the base
 * prompt mid-session -- that would mutate the prompt prefix and bust the
 * provider cache. Dynamic surfaces instruct the model to `skills_load` their
 * skill in-stream. The standing block is not in the prefix either: it changes
 * on every attach, detach, mode change and five-minute sweep of a dead
 * window's record, and both providers cache tools -> system -> messages, so in
 * the system block each of those transitions threw away every message token
 * behind it. The prompt builder carries it on `appendTrailingQuotedContext`
 * instead (agents/prompt/builder-hook.ts,
 * agents/pi-embedded-runner/trailing-model-context.ts).
 *
 * The registry is anchored on globalThis because the plugin modules that still
 * call in are evaluated more than once (hook context vs runtime context) --
 * module-local state would leave the before_prompt_build hook reading an empty
 * map (same pattern and reason as the voice session registry).
 *
 * prioritizeSurfaceSession reaches the session locator through a globalThis
 * symbol rather than an import, and that indirection is deliberate rather than
 * left over: the slot is installed by startSessionLocatorRuntime and removed by
 * stopSessionLocatorRuntime, so its presence IS the "is the locator running"
 * check. Importing prioritizeSessionLocator directly would call it after the
 * runtime had stopped, and would pull the chat-history index into this module's
 * graph. Both sides are runtime-owned now, so this is no longer a cross-package
 * bridge; collapsing it needs a lifecycle answer, not just an import.
 */

export type SurfaceEvent = "attached" | "detached";

export type SurfaceAttachment = {
  /** Surface kind: "webchat" | "voice" | "site-assist" | a runtime channel | ... */
  surface: string;
  /** Distinguishes two viewers of the same kind (two tabs, two calls). */
  instanceId: string;
  attachedAt: string;
  refreshedAt: string;
  /** Standing-line fragment override; falls back to the descriptor label. */
  label?: string;
  /**
   * One identifier the descriptor folds into its own label (the computer a
   * Sidekick window runs on, the page the extension has attached). Capped and
   * trimmed by whoever accepts it; static for the attachment's life.
   */
  meta?: string;
  /**
   * Which tab the person is looking at, for a browser the Sidekick extension
   * has paired. Unlike `meta` this CHANGES while the attachment lives: the
   * extension reports it when they switch tabs, throttled, and the panel
   * carries it on its next refresh.
   *
   * The host and the title, never the full URL: a query string is where a
   * document id, a search and a one-time token live, and none of them is
   * needed to say what somebody is looking at. Absent means there is nothing
   * to say, which a pause, an Off connection, a tab on the never-capture list
   * and a browser without the extension all amount to.
   *
   * `private-repo/1p/plans/sidekick/sections/30-extension.md`, "Design: the surface says which tab
   * the person is on", is where the rules are.
   */
  frontTab?: { host: string; title: string; at: string };
  /**
   * Extra standing-context lines owned by the surface (voice speech stack).
   * For an RPC-attached surface the FIRST line is the environment line the
   * client reported (`formatSurfaceEnvLine`), which is what an entry-worthy
   * attach copies into its transcript entry.
   */
  extraLines?: string[];
  /**
   * Skill-load instruction for the first turn of a session born with this
   * surface already attached (no transcript exists yet for an entry to land
   * in). Mid-session attaches carry the instruction in their entry instead.
   */
  firstTurnInstruction?: string;
  /** Exempt from the TTL sweep; cleared only by an explicit detach (voice). */
  persistent?: boolean;
};

type AttachInput = Omit<SurfaceAttachment, "attachedAt" | "refreshedAt">;

/**
 * Per-surface policy: how the surface renders in the standing line and
 * whether attach/detach transitions are entry-worthy (write a transcript
 * entry) or registry-only (standing line only). Registry-only is for viewers
 * that add no new formatting contract -- extra web tabs, transient opens --
 * where transcript entries would just be spam.
 *
 * Voice is deliberately NOT entry-worthy here: voice/sessions.ts owns its
 * typed start-prime and lane-serialised end entries, including per-call
 * idempotency.
 */
type SurfaceDescriptor = {
  label: string;
  entryWorthy: boolean;
  skill?: string;
  /** Label for an attachment that reported `meta` (see SurfaceAttachment). */
  withMeta?: (meta: string) => string;
};

/**
 * The surface the Sidekick extension's side panel reports itself under.
 *
 * Named here, where the descriptor lives, because more than the descriptor
 * reads it: the presence RPC admits it and the reading surfaces below count it.
 * Two readers of one string is exactly how a rule ends up keyed on a typo. It
 * routes no browser call: a call names its browser.
 */
export const SIDEKICK_BROWSER_SURFACE = "sidekick-browser";

const SURFACE_DESCRIPTORS: Record<string, SurfaceDescriptor> = {
  webchat: { label: "webchat (Arc web app, replies render as markdown)", entryWorthy: false },
  voice: { label: "live voice call (replies are spoken aloud)", entryWorthy: false },
  "site-assist": {
    // Registry-only (NOT entry-worthy): the panel is a passive viewer that adds
    // no new formatting contract, and the UI attaches/detaches it on every page
    // change / panel remount. Writing a transcript entry per transition floods
    // the session with hidden `[system] Surface attached/detached` messages
    // (observed: 200+ in one session), which the chat UI then reads as endless
    // incoming activity -- a permanently "loading" thread. The standing
    // [Active surfaces: ...] line still reflects the panel via the registry.
    label: "site-assist panel (operator is browsing the Arc app with this chat alongside)",
    entryWorthy: false,
  },
  "sidekick-desktop": {
    // Entry-worthy: a native companion window is a real arrival, and one
    // window is one long-lived viewer -- nothing like the site-assist remount
    // storm. The meta is the computer, so the model reads which machine the
    // person is sitting at (private-repo/1p/plans/sidekick/PLAN.md section 6).
    label: "sidekick-desktop (native chat window in the Sidekick companion)",
    entryWorthy: true,
    withMeta: (meta) => `sidekick-desktop (native chat window on ${meta})`,
  },
  [SIDEKICK_BROWSER_SURFACE]: {
    // Entry-worthy, same reasoning; replaces the never-called `sidekick` id.
    // The meta is the origin of the tab the operator attached, when they have.
    label: "sidekick-browser (Sidekick extension, operator's live browser session)",
    entryWorthy: true,
    withMeta: (meta) => `sidekick-browser (Sidekick extension, attached to ${meta})`,
  },
  forge: {
    // Registry-only (NOT entry-worthy): the forge catalogue is a passive
    // browse/select viewer that adds no formatting contract, and ForgePane
    // remounts when the session resolves -- so an entry per transition would
    // flood the transcript like site-assist. The standing [Active surfaces]
    // line still reflects it.
    label: "forge catalogue (operator is browsing agent templates alongside this chat)",
    entryWorthy: false,
  },
};

/** Dynamic surfaces the presence RPC accepts. Voice attaches through its own
 *  session lifecycle (voice.session.start/end), never through the RPC. */
export const RPC_ATTACHABLE_SURFACES = new Set([
  "webchat",
  "site-assist",
  "sidekick-desktop",
  SIDEKICK_BROWSER_SURFACE,
  "forge",
]);

/**
 * The environment identifiers an attachment may report, rendered as ONE extra
 * line under the surface fragment (private-repo/1p/plans/sidekick/PLAN.md section 6).
 * Allowlisted by name and capped by length: these are identifiers a client
 * knows about itself -- never credentials, never free text.
 *
 * `hardware` is the machine itself, in one phrase the host already knows how to
 * say: `MacBook Air (Mac15,12), Apple M3, 16 GB`. The operator ruling of
 * 2026-09-11 is that the agent should know what computer it is looking at
 * ("like an M5 Mac") rather than infer it from the OS name, because what a
 * machine can actually do -- run a local model, encode video, hold a large
 * build -- is a fact about the hardware and nothing else here carries it. It
 * sits beside `device`, which is the machine's NAME, and the pair renders
 * together.
 *
 * The UI copy of this list is `PRESENTATION_ENV_KEYS` in
 * `ui/src/lib/presentation.ts`: the window puts these names on its URL and the
 * presence RPC sends them back here, so the two lists are one allowlist split
 * by the wire and change together.
 */
export const SURFACE_ENV_KEYS = [
  "os",
  "osVersion",
  "device",
  "hardware",
  "app",
  "appVersion",
  "browser",
  "browserVersion",
] as const;

export type SurfaceEnvKey = (typeof SURFACE_ENV_KEYS)[number];
export type SurfaceEnv = Partial<Record<SurfaceEnvKey, string>>;

/** Per value, not per object: one long string cannot push the standing line
 *  into a paragraph, and seven of them still fit on one line. */
export const SURFACE_ENV_VALUE_MAX = 64;

/** Strip ASCII control characters (including CR/LF) so surface fields stay single-line. */
function sanitizeSurfaceField(raw: unknown, maxLength: number): string {
  if (typeof raw !== "string") {
    return "";
  }
  let cleaned = "";
  let inControlRun = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      if (!inControlRun) {
        cleaned += " ";
        inControlRun = true;
      }
      continue;
    }
    inControlRun = false;
    cleaned += raw[i];
  }
  return cleaned.trim().slice(0, maxLength);
}

/** Trim, cap and drop everything that is not an allowlisted string value.
 *  Returns undefined when nothing survives, so callers can skip the line. */
export function sanitizeSurfaceEnv(input: unknown): SurfaceEnv | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }
  const source = input as Record<string, unknown>;
  const env: SurfaceEnv = {};
  let kept = 0;
  for (const key of SURFACE_ENV_KEYS) {
    const trimmed = sanitizeSurfaceField(source[key], SURFACE_ENV_VALUE_MAX);
    if (!trimmed) {
      continue;
    }
    env[key] = trimmed;
    kept += 1;
  }
  return kept > 0 ? env : undefined;
}

function withVersion(name: string | undefined, version: string | undefined): string | undefined {
  if (!name) {
    return undefined;
  }
  return version ? `${name} ${version}` : name;
}

/**
 * The one environment line, e.g.
 * `[Sidekick desktop 1.2.0 on Windows 11, WORKSTATION1]` or
 * `[Sidekick extension 0.4 in Chrome 140 on Windows 11]`. Static for the
 * attachment's life, so it costs one prefix rebuild per transition and no
 * per-turn churn.
 *
 * The machine closes the line, because it is the one part that is about the
 * computer rather than about the software running on it: the name first and the
 * hardware in brackets after it, as
 * `[Sidekick desktop 1.2.0 on macOS 15.6, Frank's MacBook Air (MacBook Air
 * (Mac15,12), Apple M3, 16 GB)]`. Either half alone stands on its own, so a
 * host that knows the hardware but not the name still says what it is.
 */
export function formatSurfaceEnvLine(env: SurfaceEnv): string | undefined {
  const app = withVersion(env.app, env.appVersion);
  const browser = withVersion(env.browser, env.browserVersion);
  const os = withVersion(env.os, env.osVersion);

  const parts: string[] = [];
  if (app) {
    parts.push(app);
  }
  if (browser) {
    parts.push(parts.length ? `in ${browser}` : browser);
  }
  if (os) {
    parts.push(parts.length ? `on ${os}` : os);
  }
  const machine = env.device && env.hardware ? `${env.device} (${env.hardware})` : (env.device ?? env.hardware);

  let line = parts.join(" ");
  if (machine) {
    line = line ? `${line}, ${machine}` : machine;
  }
  return line ? `[${line}]` : undefined;
}

/** Dynamic records older than this without a refresh are swept (the UI
 *  refreshes every 60s while a viewer stays open; a crashed tab never sends
 *  detach). Sweeps are silent -- the standing line is authoritative. */
const STALE_AFTER_MS = 5 * 60 * 1000;

type SurfacePresenceState = {
  attachmentsBySession: Map<string, Map<string, SurfaceAttachment>>;
};

const _gs = globalThis as Record<string, unknown>;
const presenceState: SurfacePresenceState = (_gs.__g1_surfacePresenceState as SurfacePresenceState) ?? {
  attachmentsBySession: new Map(),
};
_gs.__g1_surfacePresenceState = presenceState;

const attachmentsBySession = presenceState.attachmentsBySession;
const locatorSurfacePriorityBridge = Symbol.for("player-one.session-locator.surface-priority");

function prioritizeSurfaceSession(sessionKey: string): void {
  const root = globalThis as unknown as Record<PropertyKey, unknown>;
  const prioritize = root[locatorSurfacePriorityBridge];
  if (typeof prioritize !== "function") {
    return;
  }
  try {
    (prioritize as (key: string) => void)(sessionKey);
  } catch {
    // Presence remains authoritative even when the disposable locator is unavailable.
  }
}

function descriptorFor(surface: string): SurfaceDescriptor {
  return SURFACE_DESCRIPTORS[surface] ?? { label: surface, entryWorthy: false };
}

/** The standing-line fragment for a surface, folding in the attachment's meta
 *  when the descriptor knows where to put it. */
function surfaceLabel(surface: string, meta?: string): string {
  const descriptor = descriptorFor(surface);
  return meta && descriptor.withMeta ? descriptor.withMeta(meta) : descriptor.label;
}

/**
 * The same fragment, plus which tab the person is looking at.
 *
 * This is the whole point of reporting the tab: an agent asked "what am I
 * looking at?" can answer from the line it already has, with nothing attached,
 * no prompt and no debugging banner. It is deliberately the title and the host
 * and no more, and it says "looking at" rather than "attached to", which is a
 * different and much stronger claim the `meta` above makes.
 */
function surfaceFragment(attachment: {
  surface: string;
  label?: string;
  meta?: string;
  frontTab?: { host: string; title: string };
}): string {
  const base = attachment.label ?? surfaceLabel(attachment.surface, attachment.meta);
  const tab = attachment.frontTab;
  if (!tab) {
    return base;
  }
  // The page names itself, so its title is quoted.
  const named = tab.title ? `${JSON.stringify(tab.title)} (${tab.host})` : tab.host;
  return `${base}; looking at ${named}`;
}

function sessionMap(sessionKey: string): Map<string, SurfaceAttachment> {
  let map = attachmentsBySession.get(sessionKey);
  if (!map) {
    map = new Map();
    attachmentsBySession.set(sessionKey, map);
  }
  return map;
}

function sweepStale(map: Map<string, SurfaceAttachment>): void {
  const cutoff = Date.now() - STALE_AFTER_MS;
  for (const [id, record] of map) {
    if (record.persistent) {
      continue;
    }
    if (Date.parse(record.refreshedAt) < cutoff) {
      map.delete(id);
    }
  }
}

/**
 * Baseline surface from the session key alone -- the surface the session was
 * born on, valid for its whole lifetime, requiring no events.
 *
 * `:voice:` keys get NO baseline: born-in-voice does not mean call-active
 * (the same session continues as text after hangup). Voice presence comes
 * only from the live attachment the voice session lifecycle maintains.
 * Subagent / cron / script sessions get none either -- no standing line in
 * worker prompts.
 */
function baselineSurface(sessionKey: string): string | undefined {
  const channel = extractGatewayChannelFromSessionKey(sessionKey);
  if (channel) {
    return channel;
  }
  return detectPromptSource(sessionKey) === "webchat" ? "webchat" : undefined;
}

/**
 * Register a surface on a session (idempotent upsert keyed by instanceId).
 * Writes the attach transition entry when the surface is entry-worthy and
 * this instance is genuinely new. Returns the stored record.
 */
export function attachSurface(sessionKey: string, input: AttachInput): SurfaceAttachment {
  const map = sessionMap(sessionKey);
  const existing = map.get(input.instanceId);
  const now = new Date().toISOString();
  const record: SurfaceAttachment = {
    ...existing,
    ...input,
    attachedAt: existing?.attachedAt ?? now,
    refreshedAt: now,
  };
  map.set(record.instanceId, record);
  prioritizeSurfaceSession(sessionKey);

  const descriptor = descriptorFor(record.surface);
  if (!existing && descriptor.entryWorthy) {
    recordSurfaceChange({
      sessionKey,
      surface: record.surface,
      event: "attached",
      instanceId: record.instanceId,
      skill: descriptor.skill,
      meta: record.meta,
      // The machine this window runs on is a durable fact about the
      // conversation, so it is stated once here rather than repeated in the
      // per-turn block (operator ruling 2026-09-11).
      envLine: record.extraLines?.[0],
    });
  }
  return record;
}

/** Bump a record's freshness; silently re-registers a missing one (runtime
 *  restart, sweep) WITHOUT a transition entry -- refresh means "still here",
 *  and re-announcing on every reconnect would spam the transcript. */
export function refreshSurface(sessionKey: string, input: AttachInput): SurfaceAttachment {
  const map = sessionMap(sessionKey);
  const existing = map.get(input.instanceId);
  const now = new Date().toISOString();
  const record: SurfaceAttachment = {
    ...existing,
    ...input,
    attachedAt: existing?.attachedAt ?? now,
    refreshedAt: now,
  };
  map.set(record.instanceId, record);
  prioritizeSurfaceSession(sessionKey);
  return record;
}

/** Remove a surface instance. Writes the detach entry for entry-worthy
 *  surfaces that were actually attached. */
export function detachSurface(sessionKey: string, surface: string, instanceId: string): boolean {
  const map = attachmentsBySession.get(sessionKey);
  const existing = map?.get(instanceId);
  if (!map || !existing) {
    return false;
  }
  map.delete(instanceId);
  if (map.size === 0) {
    attachmentsBySession.delete(sessionKey);
  }

  const descriptor = descriptorFor(surface);
  if (descriptor.entryWorthy) {
    recordSurfaceChange({ sessionKey, surface, event: "detached", instanceId, meta: existing.meta });
  }
  return true;
}

/**
 * The active surface set: computed baseline unioned with live dynamic
 * records, deduped by surface kind (a dynamic record wins over the baseline
 * of the same kind -- it may carry extras; the first dynamic instance of a
 * kind represents them all in the standing line).
 */
export function getActiveSurfaces(sessionKey: string): SurfaceAttachment[] {
  const map = attachmentsBySession.get(sessionKey);
  if (map) {
    sweepStale(map);
  }

  const bySurface = new Map<string, SurfaceAttachment>();
  const baseline = baselineSurface(sessionKey);
  if (baseline) {
    bySurface.set(baseline, {
      surface: baseline,
      instanceId: `baseline:${baseline}`,
      attachedAt: "",
      refreshedAt: "",
    });
  }
  if (map) {
    for (const record of map.values()) {
      const current = bySurface.get(record.surface);
      // Dynamic beats baseline; among dynamic instances the most recently
      // refreshed wins. It used to be the earliest, and that is how a window
      // that had just been closed kept describing the machine for up to five
      // minutes: a companion restarted onto a newer page, the new window said
      // what the machine was, and the standing line still came from the dead
      // window's record until the sweep took it (2026-09-11, the operator's
      // PC after the alpha.12 restart). A window that refreshed a moment ago
      // is the one the person is looking at.
      if (
        !current ||
        current.instanceId.startsWith("baseline:") ||
        Date.parse(record.refreshedAt) > Date.parse(current.refreshedAt)
      ) {
        bySurface.set(record.surface, record);
      }
    }
  }
  return Array.from(bySurface.values());
}

/** The surfaces a person reads a chat in: the web app and the two Sidekick
 *  panels, which frame the same chat view. A chat open in one of them is being
 *  read, so opening it clears its unread mark and a reply that lands while it
 *  is open leaves it read. The others (site-assist, forge) are viewers beside
 *  a chat, not readers of it. */
export const READING_SURFACES: ReadonlySet<string> = new Set(["webchat", "sidekick-desktop", SIDEKICK_BROWSER_SURFACE]);

/** Whether a live dynamic viewer of any reading surface is attached. */
export function hasReadingSurface(sessionKey: string): boolean {
  for (const surface of READING_SURFACES) {
    if (hasDynamicSurface(sessionKey, surface)) {
      return true;
    }
  }
  return false;
}

/** Whether a live dynamic viewer of this surface is attached. Unlike
 *  getActiveSurfaces, this deliberately excludes the session-key baseline:
 *  a webchat-born session is not necessarily open in a browser now. */
export function hasDynamicSurface(sessionKey: string, surface: string): boolean {
  const map = attachmentsBySession.get(sessionKey);
  if (!map) {
    return false;
  }
  sweepStale(map);
  for (const record of map.values()) {
    if (record.surface === surface) {
      return true;
    }
  }
  return false;
}

/**
 * Write a surface transition onto the system-entry rail. Defaults compose a
 * human-readable text (the UI renders it as a system card) with a model-only
 * `[e:INSTRUCTIONS]` skills_load block when the surface declares a skill --
 * the skill body then arrives in-stream as a tool result, keeping the prompt
 * prefix byte-stable. Voice owns its transition entries separately.
 *
 * The attach text carries the window's environment line when it reported one:
 * `Surface attached: sidekick-desktop (native chat window on WORKSTATION1)
 * [Sidekick desktop 0.2.0-alpha.12 on Windows 10.0.22621, WORKSTATION1
 * (Intel(R) Core(TM) i5-8600 CPU @ 3.10GHz, 32 GB)].` That is the durable half
 * of the 2026-09-11 ruling: which machine arrived is a fact of the
 * conversation, said once in the transcript, where it costs one entry and is
 * still there after the window closes. The volatile half -- what is attached
 * right now -- is the per-turn block on the model-bound tail.
 *
 * No-ops harmlessly on sessions whose transcript does not exist yet; there
 * the first-turn line from buildSurfaceContext carries the same information.
 */
export function recordSurfaceChange(opts: {
  sessionKey: string;
  surface: string;
  event: SurfaceEvent;
  instanceId: string;
  text?: string;
  skill?: string;
  meta?: string;
  /** The attachment's environment line, appended to the default attach text. */
  envLine?: string;
  type?: SystemEntryType;
  rollupKey?: string;
  modelContextLimit?: number;
  idempotencyKey?: string;
  data?: Record<string, unknown>;
}): ReturnType<typeof appendSystemEntry> {
  const descriptor = descriptorFor(opts.surface);
  const skill = opts.skill ?? descriptor.skill;
  const label = surfaceLabel(opts.surface, opts.meta);
  const text =
    opts.text ??
    (opts.event === "attached"
      ? `Surface attached: ${label}${opts.envLine ? ` ${opts.envLine}` : ""}.` +
        (skill
          ? ` [e:INSTRUCTIONS] REQUIRED: call skills_load(skill: "${skill}") before your next reply, then follow its rules while this surface is attached. [/e:INSTRUCTIONS]`
          : "")
      : `Surface detached: ${label}. Its formatting rules no longer apply.`);

  return appendSystemEntry({
    sessionKey: opts.sessionKey,
    type: opts.type ?? "system-notice",
    severity: "info",
    text,
    rollupKey: opts.rollupKey ?? `surface:${opts.surface}`,
    modelContextLimit: opts.modelContextLimit,
    data: opts.data ?? {
      source: "surface",
      surface: opts.surface,
      event: opts.event,
      instanceId: opts.instanceId,
    },
    idempotencyKey: opts.idempotencyKey ?? `surface-${opts.event}:${opts.surface}:${opts.instanceId}`,
  });
}

/**
 * The standing context block for the turn. Always present when the session has
 * any surface (baseline or dynamic); absent for subagent / cron / script
 * sessions.
 *
 * The prompt builder carries this on `appendTrailingQuotedContext`, at the end
 * of the model-bound message array and after the final cache breakpoint, NEVER
 * in the system prompt. It is rebuilt from the registry every turn and moves
 * whenever a viewer attaches, detaches, changes mode or is swept five minutes
 * after its last refresh; in the system block each of those cost a full cache
 * miss on the whole conversation behind it (operator ruling 2026-09-11). At the
 * tail it costs only its own tokens.
 */
export function buildSurfaceContext(sessionKey: string, isFirstTurn: boolean): string | undefined {
  const surfaces = getActiveSurfaces(sessionKey);
  if (surfaces.length === 0) {
    return undefined;
  }

  const fragments = surfaces.map((s) => surfaceFragment(s));
  const lines = [`[Active surfaces: ${fragments.join(" | ")}]`];

  for (const s of surfaces) {
    if (s.extraLines?.length) {
      lines.push(...s.extraLines);
    }
  }

  if (isFirstTurn) {
    for (const s of surfaces) {
      if (s.firstTurnInstruction) {
        lines.push(s.firstTurnInstruction);
      }
    }
  }

  return lines.join("\n");
}
