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
 * - `unknown`: idle cannot apply, the route's cache lifetime is not known (a GPT route here: the common case for a provider without a published one).
 * - `empty`: no past compactions yet.
 * - `fresh`: a brand-new chat: idle is off by the built-in default until its first message, and the chat has no last request.
 * - `limited`: idle cannot apply, the chat's channel shows only part of the history.
 * - `native`: idle cannot apply, the chat runs in a mode that manages its own context.
 * - `turn`: a turn is running, so "Compact now" is answered `joined_turn` and the chat compacts at the turn's next step.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";

export type Scenario = "default" | "clamped" | "idle" | "unknown" | "empty" | "turn" | "fresh" | "limited" | "native";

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
  // The built-in default since A-1127-03 (Frank, 27 Nov 2026: "Yes, at 30%").
  idle: { enabled: true, percent: 30 },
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

/** Where the runtime puts the pre-compaction warning: the larger of 3% of the point and the smaller of 10,000 tokens and a tenth of it, before the point. */
function warningLeadTokens(point: number) {
  return Math.max(Math.ceil(point * 0.03), Math.min(10_000, Math.floor(point * 0.1)));
}

function onModel(stored: Stored) {
  const setting = stored.trigger ?? DEFAULTS.trigger;
  const summary = summaryFigures(stored);
  const floor = BASE + KEPT + summary.targetTokens;
  const requested = setting === "full" ? undefined : BASE + Math.round(((WINDOW - BASE) * setting.percent) / 100);
  const raised = requested !== undefined && requested < floor;
  const idle = stored.idle?.percent ?? DEFAULTS.idle.percent;
  const effectiveTokens = setting === "full" ? WINDOW : Math.max(requested ?? 0, floor);
  return {
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    contextWindowTokens: WINDOW,
    maxOutputTokens: OUTPUT_LIMIT, // secret-scan-ok -- token count
    basePromptTokens: BASE,
    basePromptMeasured: true,
    trigger: {
      ...(requested === undefined ? {} : { requestedTokens: requested }),
      effectiveTokens,
      ...(raised ? { clamp: "raised_to_floor", floorTokens: floor } : {}),
      warningTokens: effectiveTokens - warningLeadTokens(effectiveTokens), // secret-scan-ok -- token count
      reasons: ["fixture"],
    },
    summary,
    idleThresholdTokens: BASE + Math.round(((WINDOW - BASE) * idle) / 100),
  };
}

/** What each setting is when the chat sets none: a brand-new chat has idle off, whatever kind of chat it will turn out to be. */
function defaultsOf(scenario: Scenario) {
  return scenario === "fresh" ? { ...DEFAULTS, idle: { enabled: false, percent: 30 } } : DEFAULTS;
}

/**
 * The end-of-chat cache line's states (A-1127-03), from the page's `cache=` parameter, for the chat and the Help panel
 * alike: `summarising` (idle at work, its check armed 10 minutes from now) or `summarised` (the timer compacted the chat
 * 15 minutes ago, after its last request). With no `cache=` the idle block is the scenario's.
 */
function withCacheLine(idle: ReturnType<typeof idleBlock>) {
  const cache = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("cache");
  const now = Date.now();
  if (cache === "summarising") {
    const startedAt = now - 44 * 60_000;
    const { lastCheck: _earlier, reason: _reason, ...rest } = idle as typeof idle & { lastCheck?: unknown; reason?: unknown };
    return {
      ...rest,
      applies: true,
      cacheLifetime: HOUR,
      lastRequest: { startedAt, provider: "anthropic", model: "claude-sonnet-5-5", promptTokens: 90_000 }, // secret-scan-ok -- token count
      nextCheck: { at: startedAt + 54 * 60_000, lastRequestStartedAt: startedAt },
    };
  }
  if (cache === "summarised") {
    const startedAt = now - 70 * 60_000;
    const { nextCheck: _gone, reason: _reason, ...rest } = idle as typeof idle & { nextCheck?: unknown; reason?: unknown };
    return {
      ...rest,
      applies: true,
      cacheLifetime: HOUR,
      lastRequest: { startedAt, provider: "anthropic", model: "claude-sonnet-5-5", promptTokens: 90_000 }, // secret-scan-ok -- token count
      lastCheck: { at: now - 15 * 60_000, outcome: "compacted" },
    };
  }
  return idle;
}

function idleBlock(scenario: Scenario, stored: Stored) {
  const enabled = stored.idle?.enabled ?? defaultsOf(scenario).idle.enabled;
  const reason =
    scenario === "idle"
      ? "cache_too_short"
      : scenario === "unknown"
        ? "cache_unknown"
        : scenario === "limited"
          ? "history_limited"
          : scenario === "native"
            ? "native_mode"
            : enabled
              ? undefined
              : stored.idle?.enabled === undefined
                ? "chat_kind"
                : "off";
  const applies = reason === undefined;
  // A chat that has sent a request: the idle timer's checks come with it. A brand-new chat has neither.
  const startedAt = Date.now() - 20 * 60_000;
  const hasLastRequest = scenario !== "fresh";
  return {
    applies,
    ...(reason ? { reason } : {}),
    cacheLifetime: scenario === "unknown" ? "unknown" : scenario === "idle" ? 5 * 60_000 : HOUR,
    // The route idle would compact on: a GPT route on the unknown-cache scenario, as the runtime names it.
    route:
      scenario === "unknown"
        ? { provider: "openai-codex", model: "gpt-5.5", api: "openai-codex-responses", source: "last_request" }
        : { provider: "anthropic", model: "claude-sonnet-5-5", api: "anthropic-messages", source: "last_request" },
    minimumCacheLifetimeMs: 30 * 60_000,
    ...(hasLastRequest
      ? { lastRequest: { startedAt, provider: "anthropic", model: "claude-sonnet-5-5", promptTokens: 60_000 } } // secret-scan-ok -- token count
      : {}),
    // The idle timer's next and last check (tasks 4.1 and 4.2), for a chat it is armed for.
    ...(applies && hasLastRequest ? { nextCheck: { at: startedAt + 54 * 60_000, lastRequestStartedAt: startedAt } } : {}),
    ...(applies && hasLastRequest ? { lastCheck: { at: startedAt - 3 * HOUR, outcome: "compacted" } } : {}),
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
          defaults: defaultsOf(scenario),
          effective: { ...defaultsOf(scenario), source: { trigger: "default", summary: "default", idleEnabled: "default", idlePercent: "default" } },
          applies: true,
          onModel: onModel(stored),
          idle: withCacheLine(idleBlock(scenario, stored)),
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
