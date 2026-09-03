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
 * (planning/chat-surface/surface-presence.md):
 *
 * 1. A standing `[Active surfaces: ...]` line rendered into every prompt
 *    build (buildSurfaceContext). Regenerated each turn from the registry, so
 *    it can never scroll out of context or be compacted away. The baseline
 *    surface is COMPUTED from the session key, not stored -- a telegram
 *    session reads "telegram" from turn 1 with zero event plumbing, and no
 *    failure in the dynamic layer can leave the model blind.
 * 2. Transition entries on the system-entry rail (recordSurfaceChange) for
 *    changes that alter the formatting contract mid-conversation. Voice's
 *    call-started/ended entries ride this writer (voice/sessions.ts).
 *
 * Cache discipline (established by voice): the skill body for a surface is
 * never injected into the base prompt mid-session -- that would mutate the
 * prompt prefix and bust the provider cache. Dynamic surfaces instruct the
 * model to `skills_load` their skill in-stream; the standing line changes
 * only on attach/detach transitions.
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
  /** Extra standing-context lines owned by the surface (voice speech stack). */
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
const SURFACE_DESCRIPTORS: Record<string, { label: string; entryWorthy: boolean; skill?: string }> = {
  webchat: { label: "webchat (Easy web app, replies render as markdown)", entryWorthy: false },
  voice: { label: "live voice call (replies are spoken aloud)", entryWorthy: false },
  "site-assist": {
    // Registry-only (NOT entry-worthy): the panel is a passive viewer that adds
    // no new formatting contract, and the UI attaches/detaches it on every page
    // change / panel remount. Writing a transcript entry per transition floods
    // the session with hidden `[system] Surface attached/detached` messages
    // (observed: 200+ in one session), which the chat UI then reads as endless
    // incoming activity -- a permanently "loading" thread. The standing
    // [Active surfaces: ...] line still reflects the panel via the registry.
    label: "site-assist panel (operator is browsing the Easy app with this chat alongside)",
    entryWorthy: false,
  },
  "easy-rider": {
    label: "easy-rider browser extension (operator's live browser session)",
    entryWorthy: true,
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
export const RPC_ATTACHABLE_SURFACES = new Set(["webchat", "site-assist", "easy-rider", "forge"]);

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
const locatorSurfacePriorityBridge = Symbol.for("easy.session-locator.surface-priority");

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

function descriptorFor(surface: string): { label: string; entryWorthy: boolean; skill?: string } {
  return SURFACE_DESCRIPTORS[surface] ?? { label: surface, entryWorthy: false };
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
    recordSurfaceChange({ sessionKey, surface, event: "detached", instanceId });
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
      // Dynamic beats baseline; among dynamic instances the earliest wins.
      if (!current || current.instanceId.startsWith("baseline:")) {
        bySurface.set(record.surface, record);
      }
    }
  }
  return Array.from(bySurface.values());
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
  type?: SystemEntryType;
  rollupKey?: string;
  modelContextLimit?: number;
  idempotencyKey?: string;
  data?: Record<string, unknown>;
}): ReturnType<typeof appendSystemEntry> {
  const descriptor = descriptorFor(opts.surface);
  const skill = opts.skill ?? descriptor.skill;
  const text =
    opts.text ??
    (opts.event === "attached"
      ? `Surface attached: ${descriptor.label}.` +
        (skill
          ? ` [e:INSTRUCTIONS] REQUIRED: call skills_load(skill: "${skill}") before your next reply, then follow its rules while this surface is attached. [/e:INSTRUCTIONS]`
          : "")
      : `Surface detached: ${descriptor.label}. Its formatting rules no longer apply.`);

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
 * The standing context block for the prompt build. Always present when the
 * session has any surface (baseline or dynamic); absent for subagent /
 * cron / script sessions. Changes only on attach/detach transitions, so the
 * prompt prefix stays stable between them.
 */
export function buildSurfaceContext(sessionKey: string, isFirstTurn: boolean): string | undefined {
  const surfaces = getActiveSurfaces(sessionKey);
  if (surfaces.length === 0) {
    return undefined;
  }

  const fragments = surfaces.map((s) => s.label ?? descriptorFor(s.surface).label);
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
