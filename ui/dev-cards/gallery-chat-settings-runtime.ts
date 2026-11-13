/**
 * The chat settings gallery's stand-in for the runtime's compaction half
 * (`sessions.compaction.get`, `sessions.patch { compaction }`, `chat.reports.list`, `chat.compact`,
 * `chat.activity`, `session_index.get`), over the shell gallery's fake gateway. It keeps the session's own settings
 * and answers with figures worked out from them the way the runtime's resolver does in outline (a percentage trigger
 * counts the room above the base prompt, a compaction must free something, a summary is capped at the model's output
 * limit), so a change in the modal moves the figures. Nothing here ships; it sits outside the app's entry graph.
 *
 * `scenario`:
 * - `default`: no settings of the chat's own, idle on.
 * - `clamped`: a 20% trigger and a 30% summary, so the trigger is raised and the summary lowered.
 * - `idle`: idle cannot apply, the route's cache lasts five minutes.
 * - `unknown`: idle cannot apply, the route's cache lifetime is not known (the common case for a provider without a published one).
 * - `empty`: no past compactions yet.
 * - `turn`: a turn is running, so "Compact now" is answered `joined_turn` and the chat compacts at the turn's next step.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";

export type Scenario = "default" | "clamped" | "idle" | "unknown" | "empty" | "turn";

type Stored = {
  trigger?: "full" | { percent: number };
  summary?: { tokens: number } | { percent: number };
  idle?: { enabled?: boolean; percent?: number };
};
type Patch = {
  trigger?: Stored["trigger"] | null;
  summary?: Stored["summary"] | null;
  idle?: { enabled?: boolean | null; percent?: number | null } | null;
};

const WINDOW = 200_000;
const BASE = 20_000;
const KEPT = 5_000;
const OUTPUT_LIMIT = 64_000;
const HOUR = 3_600_000;

const DEFAULTS = {
  trigger: { percent: 95 },
  summary: { tokens: 10_000 },
  idle: { enabled: true, percent: 40 },
  source: { trigger: "default", summary: "default", idleEnabled: "default", idlePercent: "default" },
};

function applyPatch(stored: Stored, patch: Patch): Stored {
  const next: Stored = { ...stored };
  if (patch.trigger === null) delete next.trigger;
  else if (patch.trigger !== undefined) next.trigger = patch.trigger;
  if (patch.summary === null) delete next.summary;
  else if (patch.summary !== undefined) next.summary = patch.summary;
  if (patch.idle === null) {
    delete next.idle;
  } else if (patch.idle !== undefined) {
    const idle = { ...next.idle };
    if (patch.idle.enabled === null) delete idle.enabled;
    else if (patch.idle.enabled !== undefined) idle.enabled = patch.idle.enabled;
    if (patch.idle.percent === null) delete idle.percent;
    else if (patch.idle.percent !== undefined) idle.percent = patch.idle.percent;
    if (Object.keys(idle).length > 0) next.idle = idle;
    else delete next.idle;
  }
  return next;
}

function summaryFigures(stored: Stored) {
  const setting = stored.summary ?? DEFAULTS.summary;
  const requested = "tokens" in setting ? setting.tokens : Math.round((WINDOW * setting.percent) / 100); // secret-scan-ok -- token count
  // The reply that writes the summary must fit the model's output limit and also leave room to think first, so the
  // summary is capped at half of it (the runtime's own answers for a small model show the same: 4,096 of 8,192).
  const cap = Math.floor(OUTPUT_LIMIT / 2);
  const target = Math.min(requested, cap);
  const replyRoom = Math.min(OUTPUT_LIMIT, target * 2); // secret-scan-ok -- token count
  return { requestedTokens: requested, targetTokens: target, replyRoomTokens: replyRoom, cappedByOutputLimit: requested > cap }; // secret-scan-ok -- token count
}

function onModel(stored: Stored) {
  const setting = stored.trigger ?? DEFAULTS.trigger;
  const summary = summaryFigures(stored);
  const floor = BASE + KEPT + summary.targetTokens;
  const requested = setting === "full" ? undefined : BASE + Math.round(((WINDOW - BASE) * setting.percent) / 100);
  const raised = requested !== undefined && requested < floor;
  const idle = stored.idle?.percent ?? DEFAULTS.idle.percent;
  return {
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    contextWindowTokens: WINDOW,
    maxOutputTokens: OUTPUT_LIMIT, // secret-scan-ok -- token count
    basePromptTokens: BASE,
    basePromptMeasured: true,
    trigger: {
      ...(requested === undefined ? {} : { requestedTokens: requested }),
      effectiveTokens: setting === "full" ? WINDOW : Math.max(requested ?? 0, floor),
      ...(raised ? { clamp: "raised_to_floor", floorTokens: floor } : {}),
      warningTokens: WINDOW - 5_000,
      reasons: ["fixture"],
    },
    summary,
    idleThresholdTokens: BASE + Math.round(((WINDOW - BASE) * idle) / 100),
  };
}

function idleBlock(scenario: Scenario, stored: Stored) {
  const enabled = stored.idle?.enabled ?? DEFAULTS.idle.enabled;
  const tooShort = scenario === "idle";
  const unknown = scenario === "unknown";
  return {
    applies: enabled && !tooShort && !unknown,
    ...(tooShort ? { reason: "cache_too_short" } : unknown ? { reason: "cache_unknown" } : enabled ? {} : { reason: "off" }),
    cacheLifetime: unknown ? "unknown" : tooShort ? 5 * 60_000 : HOUR,
    minimumCacheLifetimeMs: 30 * 60_000,
    // No nextCheck and no lastCheck: the runtime sends neither until the idle timer is built (task 4.1).
  };
}

const SUMMARIES = [
  [
    "## What was decided",
    "",
    "- The Wednesday 18:00 taster is held for two people, under the name Ada.",
    "- Payment is on the day; the studio takes cards and cash.",
    "",
    "## Still open",
    "",
    "Whether a friend joins on Friday. The studio needs to know by Thursday noon.",
  ].join("\n"),
  [
    "## Booking so far",
    "",
    "Two tasters booked, one glazing evening pencilled in. Tamsin asked for a note on any allergies to the glaze.",
  ].join("\n"),
  "## Opening request\n\nThe operator asked for pottery classes near the office, with evenings preferred.",
  "## Start\n\nA greeting and the first question about class times.",
];

function reports(sessionKey: string) {
  const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
  const range = (first: number, last: number) => ({ firstEntryId: null, lastEntryId: null, firstTurnNo: first, lastTurnNo: last, fromTs: null, toTs: null });
  const row = (n: number, hours: number, first: number, last: number, extra: Record<string, unknown> = {}) => ({
    sessionKey,
    operationId: `op-${n}`,
    compactionEntryId: `entry-${n}`,
    createdAt: ago(hours),
    report: SUMMARIES[n - 1],
    coveredRange: range(first, last),
    ...extra,
  });
  return [
    row(1, 2, 43, 61, { startedBy: "idle", requestSource: "auto", sizes: { sourcePrefixTokens: 394_423, replacementTokens: 6_573, savingsTokens: 387_850 } }),
    row(2, 30, 21, 42, { startedBy: "operator", requestSource: "user", sizes: { sourcePrefixTokens: 210_118, replacementTokens: 8_904, savingsTokens: 201_214 } }),
    row(3, 80, 3, 20, { startedBy: "trigger", requestSource: "auto", sizes: { sourcePrefixTokens: 188_640, replacementTokens: 9_870, savingsTokens: 178_770 } }),
    row(4, 200, 1, 2),
  ];
}

/** Makes the gateway answer the compaction reads and writes from a kept record of the chat's own settings. */
export function installCompactionRuntime(gateway: GatewayClient, sessionKey: string, scenario: Scenario): void {
  let stored: Stored = scenario === "clamped" ? { trigger: { percent: 20 }, summary: { percent: 30 } } : {};
  let compacting = false;
  const original = gateway.request.bind(gateway);
  const reply = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });

  gateway.request = async (method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case "sessions.compaction.get":
        return reply(method, {
          ok: true,
          key: sessionKey,
          ...(Object.keys(stored).length > 0 ? { stored } : {}),
          defaults: DEFAULTS,
          effective: { ...DEFAULTS, source: { trigger: "default", summary: "default", idleEnabled: "default", idlePercent: "default" } },
          applies: true,
          onModel: onModel(stored),
          idle: idleBlock(scenario, stored),
        });
      case "sessions.patch":
        stored = applyPatch(stored, (params.compaction ?? {}) as Patch);
        return reply(method, { ok: true, key: sessionKey, entry: { compaction: stored } });
      case "chat.reports.list":
        return reply(method, { sessionKey, reports: scenario === "empty" ? [] : reports(sessionKey), eventuallyConsistent: true });
      case "chat.compact":
        if (scenario === "turn") return reply(method, { ok: true, key: sessionKey, status: "joined_turn" });
        compacting = true;
        return reply(method, { ok: true, key: sessionKey, status: "started", episodeId: "ep-gallery" });
      case "chat.activity":
        return reply(method, {
          sessionActivity: { compacting, active: scenario === "turn", state: scenario === "turn" ? "running" : "idle" },
        });
      case "session_index.get":
        return reply(method, {
          session: {
            agentId: "main",
            projectId: null,
            createdAt: new Date(Date.now() - 9 * 24 * HOUR).toISOString(),
            lastTextAt: new Date(Date.now() - 5 * 60_000).toISOString(),
            messageCount: 61,
            model: "anthropic/claude-sonnet-5-5",
            title: "Pottery studio timetable",
          },
        });
      default:
        return original(method, params);
    }
  };
}
