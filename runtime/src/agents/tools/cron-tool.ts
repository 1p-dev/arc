import { createHash } from "node:crypto";
import { Type } from "@sinclair/typebox";
import { loadConfig } from "../../config/config.js";
import { normalizeCronJobCreate, normalizeCronJobPatch } from "../../cron/normalize.js";
import { withCronResultsDestination } from "../../cron/results-destination.js";
import { parentLineageOf } from "../../cron/scheduled-lineage.js";
import type { CronDelivery, CronJobCreate, CronJobCreatedBy, CronMessageChannel } from "../../cron/types.js";
import { compareAndUpdateWatchState, resolveCronWatchStatePath } from "../../cron/watch-state.js";
import { normalizeHttpWebhookUrl } from "../../cron/webhook-url.js";
import { wrapExternalContent } from "../../security/external-content.js";
import { extractAttachmentManifestFromText } from "../../sessions/chat-attachment-manifest-codec.js";
import {
  formatAudioTranscriptReferenceLine,
  readAudioTranscriptReference,
} from "../../sessions/large-transcript-reference-strip.js";
import { originToRecord, type TurnOrigin } from "../../sessions/message-origin.js";
import { userSpeakerLabel } from "../../sessions/message-speaker.js";
import { extractCronJobIdFromSessionKey, parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { isSystemEntryKeptInMemory, isTypedSystemEntry, systemEntryLabel } from "../../sessions/system-entry-reader.js";
import { extractTextFromChatContent } from "../../shared/chat-content.js";
import { isRecord, truncateUtf16Safe } from "../../utils.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import { programModelConfirm, programModelJobChanges } from "../confirm/program-model.js";
import { jobTargetRefusal } from "../harness-permissions/index.js";
import { resolveAgentNotRoutableRefRefusal, spendAgentNotRoutableRefGrant } from "../model-pin-approval.js";
import { optionalStringEnum, stringEnum } from "../schema/typebox.js";
import { readRunTurnOrigin } from "../turn-origin.js";
import { type AnyAgentTool, jsonResult, readStringParam, ToolInputError } from "./common.js";
import { callGatewayTool, readGatewayCallOptions, type GatewayCallOptions } from "./gateway.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import { resolveInternalSessionKey, resolveMainSessionAlias } from "./sessions-helpers.js";

// NOTE: We use Type.Object({}, { additionalProperties: true }) for job/patch
// instead of CronAddParamsSchema/CronJobPatchSchema because the runtime schemas
// contain nested unions. Tool schemas need to stay provider-friendly, so we
// accept "any object" here and validate at runtime.

const CRON_ACTIONS = [
  "status",
  "list",
  "add",
  "update",
  "remove",
  "run",
  "runs",
  "wake",
  // Self-reference actions for watcher/poll jobs (gaps G1, G4) and agent-driven
  // bounded retries. These resolve the *calling* job from the run's own session
  // key, so a recurring job needs no hardcoded job id.
  "disable-self",
  "watch-state",
  "attempt",
  "reset-attempts",
  "reschedule-self",
  "delete-self",
] as const;

const CRON_WAKE_MODES = ["now", "next-sentry"] as const;
const CRON_RUN_MODES = ["due", "force"] as const;

// Filter/pagination enums mirror the runtime cron.list / cron.runs schemas
// (gateway/protocol/schema/cron.ts). The tool forwards only the values it
// recognises so the runtime's additionalProperties:false validation holds.
const CRON_JOBS_ENABLED_FILTER = ["all", "enabled", "disabled"] as const;
const CRON_JOBS_SORT_BY = ["nextRunAtMs", "updatedAtMs", "name"] as const;
const CRON_SORT_DIR = ["asc", "desc"] as const;
const CRON_RUNS_SCOPE = ["job", "all"] as const;
const CRON_RUNS_STATUS_FILTER = ["all", "ok", "error", "skipped"] as const;
const CRON_RUN_STATUS_VALUES = ["ok", "error", "skipped"] as const;
const CRON_DELIVERY_STATUS_VALUES = ["delivered", "not-delivered", "unknown", "not-requested"] as const;

type CronRunStatusValue = (typeof CRON_RUN_STATUS_VALUES)[number];
type CronDeliveryStatusValue = (typeof CRON_DELIVERY_STATUS_VALUES)[number];

function readFiniteInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.floor(value);
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function readEnumValue<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

function readEnumArray<T extends string>(value: unknown, allowed: readonly T[]): T[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const filtered = Array.from(
    new Set(value.filter((entry): entry is T => readEnumValue(entry, allowed) !== undefined)),
  );
  return filtered.length > 0 ? filtered : undefined;
}

const REMINDER_CONTEXT_MESSAGES_MAX = 10;
const REMINDER_CONTEXT_PER_MESSAGE_MAX = 220;
const REMINDER_CONTEXT_TOTAL_MAX = 700;
const REMINDER_CONTEXT_MARKER = "\n\nRecent context:\n";

// Flattened schema: runtime validates per-action requirements.
const CronToolSchema = Type.Object(
  {
    action: stringEnum(CRON_ACTIONS),
    gatewayUrl: Type.Optional(Type.String()),
    gatewayToken: Type.Optional(Type.String()),
    timeoutMs: Type.Optional(Type.Number()),
    includeDisabled: Type.Optional(Type.Boolean()),
    job: Type.Optional(Type.Object({}, { additionalProperties: true })),
    jobId: Type.Optional(Type.String()),
    id: Type.Optional(Type.String()),
    patch: Type.Optional(Type.Object({}, { additionalProperties: true })),
    text: Type.Optional(Type.String()),
    mode: optionalStringEnum(CRON_WAKE_MODES),
    runMode: optionalStringEnum(CRON_RUN_MODES),
    contextMessages: Type.Optional(Type.Number({ minimum: 0, maximum: REMINDER_CONTEXT_MESSAGES_MAX })),
    project_id: Type.Optional(Type.String()),
    projectId: Type.Optional(Type.String()),
    confirm: Type.Optional(Type.String({ description: "A confirm token, when the tool asks for one." })),
    reason: Type.Optional(Type.String({ description: "With confirm: one line on why." })),
    // Filter + pagination for list/runs (forwarded to the matching runtime RPC).
    limit: Type.Optional(Type.Number()),
    offset: Type.Optional(Type.Number()),
    query: Type.Optional(Type.String()),
    sortDir: optionalStringEnum(CRON_SORT_DIR),
    // list only
    enabled: optionalStringEnum(CRON_JOBS_ENABLED_FILTER),
    sortBy: optionalStringEnum(CRON_JOBS_SORT_BY),
    // runs only
    scope: optionalStringEnum(CRON_RUNS_SCOPE),
    status: optionalStringEnum(CRON_RUNS_STATUS_FILTER),
    statuses: Type.Optional(Type.Array(stringEnum(CRON_RUN_STATUS_VALUES))),
    deliveryStatus: optionalStringEnum(CRON_DELIVERY_STATUS_VALUES),
    deliveryStatuses: Type.Optional(Type.Array(stringEnum(CRON_DELIVERY_STATUS_VALUES))),
    // watch-state only: the current observed selector value (hashed, never stored
    // raw), an optional sub-key for jobs that watch more than one thing, and
    // whether to record the new value (default true; pass false to peek).
    value: Type.Optional(Type.String()),
    key: Type.Optional(Type.String()),
    update: Type.Optional(Type.Boolean()),
    // attempt only: optional cap so the action also returns exhausted = count >= max.
    max: Type.Optional(Type.Number()),
    // reschedule-self only: the new cadence (exactly one of every / at / cron / rules).
    // `every` accepts a duration string ("30s", "5m", "1h", "1d") or a number of ms.
    every: Type.Optional(Type.Union([Type.String(), Type.Number()])),
    at: Type.Optional(Type.String()),
    cron: Type.Optional(Type.String()),
    // Fixed clock times: each rule has optional weekdays ("mon".."sun", absent =
    // every day) and 24-hour "HH:MM" times. `times` with `days` is one rule inline.
    rules: Type.Optional(
      Type.Array(
        Type.Object({
          days: Type.Optional(Type.Array(Type.String())),
          times: Type.Array(Type.String()),
        }),
      ),
    ),
    times: Type.Optional(Type.Array(Type.String())),
    days: Type.Optional(Type.Array(Type.String())),
    tz: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);

type CronToolOptions = {
  agentSessionKey?: string;
  /**
   * The channel identity driving the turn that is using this tool. Stamped onto
   * a job at creation as `createdBy`, which is how a task created in a
   * dashboard chat gets an owner at all -- its session key names no person, so
   * elevation would otherwise have nobody to ask the allow-list about.
   */
  turnProvider?: string;
  turnSenderId?: string;
  turnAccountId?: string;
  /** The turn using the tool: a callback it sets carries this turn's origin (`agents/turn-origin.ts`). */
  operatorDeviceTurn?: OperatorDeviceTurn;
};

/** The turn using the tool: the one its caller states, else the one its run holds (`agents/turn-origin.ts`). */
function settingTurnOf(opts: CronToolOptions | undefined): TurnOrigin {
  return opts?.operatorDeviceTurn?.origin ?? readRunTurnOrigin(opts?.operatorDeviceTurn?.runId ?? undefined);
}

type GatewayToolCaller = typeof callGatewayTool;

type CronToolDeps = {
  callGatewayTool?: GatewayToolCaller;
  /** Injected for tests; defaults to the real durable watch-state store (G4). */
  compareWatchState?: typeof compareAndUpdateWatchState;
};

type ChatMessage = {
  role?: unknown;
  content?: unknown;
};

function stripExistingContext(text: string) {
  const index = text.indexOf(REMINDER_CONTEXT_MARKER);
  if (index === -1) {
    return text;
  }
  return text.slice(0, index).trim();
}

function truncateText(input: string, maxLen: number) {
  if (input.length <= maxLen) {
    return input;
  }
  const truncated = truncateUtf16Safe(input, Math.max(0, maxLen - 3)).trimEnd();
  return `${truncated}...`;
}

/**
 * One line of a reminder's recent context: who said it, and what. `User` is
 * the operator only: a teammate, another agent, a connected instance, a harness
 * or an app is named as `sessions/message-speaker.ts` names it. A typed system
 * entry is never a speaker: a durable fact is labelled with its own type and
 * the rest is left out (sessions/system-entry-reader.ts).
 */
function extractMessageText(message: ChatMessage): { label: string; text: string } | null {
  const role = typeof message.role === "string" ? message.role : "";
  if (role !== "user" && role !== "assistant") {
    return null;
  }
  const systemEntry = isTypedSystemEntry(message);
  if (systemEntry && !isSystemEntryKeptInMemory(message)) {
    return null;
  }
  const rawText = extractTextFromChatContent(message.content);
  const transcript = role === "user" && !systemEntry ? readAudioTranscriptReference(message) : undefined;
  const visibleRaw = transcript && rawText ? extractAttachmentManifestFromText(rawText).text.trim() : rawText;
  const refLine =
    transcript && (!visibleRaw || !visibleRaw.includes(transcript.path))
      ? formatAudioTranscriptReferenceLine(transcript)
      : undefined;
  const text = [visibleRaw, refLine].filter((part): part is string => Boolean(part)).join("\n\n");
  if (!text) {
    return null;
  }
  const label = systemEntry ? systemEntryLabel(message) : role === "user" ? userSpeakerLabel(message) : "Assistant";
  return { label, text };
}

async function buildReminderContextLines(params: {
  agentSessionKey?: string;
  gatewayOpts: GatewayCallOptions;
  contextMessages: number;
  callGatewayTool: GatewayToolCaller;
}) {
  const maxMessages = Math.min(REMINDER_CONTEXT_MESSAGES_MAX, Math.max(0, Math.floor(params.contextMessages)));
  if (maxMessages <= 0) {
    return [];
  }
  const sessionKey = params.agentSessionKey?.trim();
  if (!sessionKey) {
    return [];
  }
  const cfg = loadConfig();
  const { mainKey, alias } = resolveMainSessionAlias(cfg);
  const resolvedKey = resolveInternalSessionKey({ key: sessionKey, alias, mainKey });
  try {
    const res = await params.callGatewayTool<{ messages: Array<unknown> }>("chat.history", params.gatewayOpts, {
      sessionKey: resolvedKey,
      limit: maxMessages,
    });
    const messages = Array.isArray(res?.messages) ? res.messages : [];
    const parsed = messages
      .map((msg) => extractMessageText(msg as ChatMessage))
      .filter((msg): msg is { label: string; text: string } => Boolean(msg));
    const recent = parsed.slice(-maxMessages);
    if (recent.length === 0) {
      return [];
    }
    const lines: string[] = [];
    let total = 0;
    for (const entry of recent) {
      const text = truncateText(entry.text, REMINDER_CONTEXT_PER_MESSAGE_MAX);
      const line = `- ${entry.label}: ${text}`;
      total += line.length;
      if (total > REMINDER_CONTEXT_TOTAL_MAX) {
        break;
      }
      lines.push(line);
    }
    return lines;
  } catch {
    return [];
  }
}

/**
 * Resolve the id of the cron job whose run is calling this tool, from the run's
 * own session key (`agent:<agentId>:cron:<jobId>[:run:<runId>]`). Used by the
 * self-reference actions (disable-self, watch-state) so a poll-watcher does not
 * have to hardcode its own id (gap G1). Returns undefined when the caller is not
 * an isolated cron run (e.g. a custom `session:` target, or a main-session call).
 * Parses the raw key (not the lowercasing parseAgentSessionKey) to preserve the
 * job id's original case.
 */
function resolveCallingCronJobId(agentSessionKey?: string): string | undefined {
  return extractCronJobIdFromSessionKey(agentSessionKey);
}

function stripThreadSuffixFromSessionKey(sessionKey: string): string {
  const normalized = sessionKey.toLowerCase();
  const idx = normalized.lastIndexOf(":thread:");
  if (idx <= 0) {
    return sessionKey;
  }
  const parent = sessionKey.slice(0, idx).trim();
  return parent ? parent : sessionKey;
}

function inferDeliveryFromSessionKey(agentSessionKey?: string): CronDelivery | null {
  const rawSessionKey = agentSessionKey?.trim();
  if (!rawSessionKey) {
    return null;
  }
  const parsed = parseAgentSessionKey(stripThreadSuffixFromSessionKey(rawSessionKey));
  if (!parsed || !parsed.rest) {
    return null;
  }
  const parts = parsed.rest.split(":").filter(Boolean);
  if (parts.length === 0) {
    return null;
  }
  const head = parts[0]?.trim().toLowerCase();
  if (!head || head === "main" || head === "subagent" || head === "acp") {
    return null;
  }

  // buildAgentPeerSessionKey encodes peers as:
  // - direct:<peerId>
  // - <channel>:direct:<peerId>
  // - <channel>:<accountId>:direct:<peerId>
  // - <channel>:group:<peerId>
  // - <channel>:channel:<peerId>
  // Note: legacy keys may use "dm" instead of "direct".
  // Threaded sessions append :thread:<id>, which we strip so delivery targets the parent peer.
  // NOTE: Telegram forum topics encode as <chatId>:topic:<topicId> and should be preserved.
  const markerIndex = parts.findIndex(
    (part) =>
      part.toLowerCase() === "direct" ||
      part.toLowerCase() === "dm" ||
      part.toLowerCase() === "group" ||
      part.toLowerCase() === "channel",
  );
  if (markerIndex === -1) {
    return null;
  }
  const peerId = parts
    .slice(markerIndex + 1)
    .join(":")
    .trim();
  if (!peerId) {
    return null;
  }
  const marker = parts[markerIndex]?.toLowerCase();
  if ((marker === "direct" || marker === "dm") && peerId.toLowerCase().startsWith("unidentified-")) {
    return null;
  }

  let channel: CronMessageChannel | undefined;
  if (markerIndex >= 1) {
    channel = parts[0]?.trim().toLowerCase() as CronMessageChannel;
  }

  const delivery: CronDelivery = { mode: "announce", to: peerId };
  if (channel) {
    delivery.channel = channel;
  }
  return delivery;
}

const DURATION_MS_RE = /^(\d+)\s*(ms|s|m|h|d)$/i;

/** Parse a reschedule-self `every` value (a duration string like "30s"/"1h", or a number of ms) into ms. */
function parseEveryMs(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
  }
  if (typeof raw !== "string") {
    return undefined;
  }
  const match = DURATION_MS_RE.exec(raw.trim());
  if (!match) {
    return undefined;
  }
  const value = Number(match[1]);
  const unit = (match[2] ?? "").toLowerCase();
  const mult = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
  const ms = value * mult;
  return ms > 0 ? ms : undefined;
}

/** The stored texts of a run, and of a job's last one, that can hold words from outside: a provider's, a server's. */
const RUN_TEXT_FIELDS = ["error", "summary", "deliveryError"] as const;
const JOB_STATE_TEXT_FIELDS = ["lastError", "lastDeliveryError"] as const;

function fenceTextFields(record: unknown, fields: readonly string[]): unknown {
  if (!isRecord(record)) {
    return record;
  }
  const fenced: Record<string, unknown> = { ...record };
  for (const field of fields) {
    const text = record[field];
    if (typeof text === "string" && text) {
      // The marker id comes from the text, so the same answer reads the same on every call: loop detection
      // (`tool-loop-detection.ts`) compares answers. The wrapper replaces any marker in the text, whatever its id.
      const markerId = createHash("sha256").update(`${field}\n${text}`).digest("hex").slice(0, 16);
      fenced[field] = wrapExternalContent(text, { source: "unknown", includeWarning: false, markerId }).trimStart();
    }
  }
  return fenced;
}

/** A copy of a job, a page of jobs or a page of runs as the agent reads it, its stored run texts fenced. */
function fenceStoredRunTexts(result: unknown): unknown {
  if (!isRecord(result)) {
    return result;
  }
  return {
    ...result,
    ...(Array.isArray(result.entries)
      ? { entries: result.entries.map((entry) => fenceTextFields(entry, RUN_TEXT_FIELDS)) }
      : {}),
    ...(Array.isArray(result.jobs) ? { jobs: result.jobs.map((job) => fenceStoredRunTexts(job)) } : {}),
    ...(isRecord(result.state) ? { state: fenceTextFields(result.state, JOB_STATE_TEXT_FIELDS) } : {}),
  };
}

export function createCronTool(opts?: CronToolOptions, deps?: CronToolDeps): AnyAgentTool {
  const callGateway = deps?.callGatewayTool ?? callGatewayTool;
  const compareWatchState = deps?.compareWatchState ?? compareAndUpdateWatchState;
  return {
    label: "Cron",
    name: "cron",
    ownerOnly: true,
    description: `Manage Gateway cron jobs and send wake events. Actions: status, list, add, update, remove, run, runs, wake, disable-self, watch-state. add takes job:{...} whose required keys are name, schedule, sessionTarget, wakeMode and payload -- the kind tags the rest, schedule being {kind:"at",at} | {kind:"every",everyMs,anchorMs?} | {kind:"cron",expr,tz?,staggerMs?} | {kind:"times",rules:[{days?:["mon",...],times:["14:00",...]},...],tz?}, and payload {kind:"agentTurn",message} | {kind:"systemEvent",text} | {kind:"sessionInput",systemMessage,uiMessage,maxRuns}. Everything else on the job is optional: agentId (at job level, never inside payload; omit it to use the default agent), sessionKey, description, enabled, deleteAfterRun, delivery{mode,channel?,to?,accountId?,bestEffort?,deliverWhenQuiet?,failureDestination?} and failureAlert -- and an agentTurn payload also takes model, thinking, fallbacks, timeoutSeconds, elevated, lightContext, deliver, channel, to and bestEffortDeliver. Read the cron-scheduling skill before using add/update -- it covers what belongs in those fields (schedule, payload, delivery, sessionTarget) and common patterns. Schedule types: "at" (one-shot), "every" (interval), "cron" (expression), "times" (fixed clock times by rules: each rule has optional weekdays "mon".."sun", absent for every day, and 1 to 24 24-hour "HH:MM" times; up to 24 rules; runs in tz, else the runtime's zone). One job holds every rule of one task: "Mondays at 14:00 and 16:00, Thursdays at 13:00 and 20:00" is {kind:"times",rules:[{days:["mon"],times:["14:00","16:00"]},{days:["thu"],times:["13:00","20:00"]}],tz:"Europe/London"} -- never several jobs or clones for one task. Session targets: "main", "isolated", "current", "session:<id>". Default: isolated agentTurn jobs unless current-session binding is needed. update merges the patch; to clear a model or thinking pin pass payload.model:null (or payload.thinking:null) -- omitting the field leaves it unchanged. list accepts includeDisabled plus limit/offset/query/enabled/sortBy/sortDir. runs reads run history: pass jobId for one job, or omit it (or scope:"all") for history across every job, optionally filtered by status/deliveryStatus/query and paged with limit/offset/sortDir. WATCHER actions (call only from inside a recurring poll job; they resolve the calling job from its own session key, no jobId needed): disable-self turns the current job off once its condition is met; watch-state{value,key?,update?} compares the current observed value against the last run's (stored as a hash) and returns {changed,firstObservation,...} so a poll delivers only when the value actually changes -- the recipe is fetch -> watch-state(value) -> deliver only when changed is true AND firstObservation is false (the very first call records a baseline and returns changed+firstObservation both true, so do not alert on it). SELF-MANAGEMENT actions (call only from inside a recurring job; they resolve the calling job from its own session key, no jobId needed): attempt{max?} bumps a DURABLE per-job counter and returns {attemptCount, exhausted?} for bounded retries; reset-attempts zeros it; reschedule-self{every|at|cron|rules} changes THIS job's own cadence (e.g. fast then slow); delete-self removes this job (the terminal action for stop-on-success or exhausted-budget). Load the cron-self-manage skill for the self-management/retry patterns.`,
    parameters: CronToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const action = readStringParam(params, "action", { required: true });
      // Read before the recovery steps below reshape the call.
      const confirm = toolCallConfirmOf("cron", params);
      const confirmProgramModels = (payload: unknown) =>
        programModelConfirm(programModelJobChanges(payload, loadConfig()), {
          confirm,
          sessionKey: opts?.agentSessionKey,
          runId: opts?.operatorDeviceTurn?.runId,
        });
      const gatewayOpts: GatewayCallOptions = {
        ...readGatewayCallOptions(params),
        timeoutMs:
          typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) ? params.timeoutMs : 60_000,
      };

      switch (action) {
        case "status":
          return jsonResult(await callGateway("cron.status", gatewayOpts, {}));
        case "list": {
          const listParams: Record<string, unknown> = {
            includeDisabled: Boolean(params.includeDisabled),
          };
          const limit = readFiniteInt(params.limit);
          if (limit !== undefined) {
            listParams.limit = limit;
          }
          const offset = readFiniteInt(params.offset);
          if (offset !== undefined) {
            listParams.offset = offset;
          }
          const query = readNonEmptyString(params.query);
          if (query !== undefined) {
            listParams.query = query;
          }
          const enabled = readEnumValue(params.enabled, CRON_JOBS_ENABLED_FILTER);
          if (enabled !== undefined) {
            listParams.enabled = enabled;
          }
          const sortBy = readEnumValue(params.sortBy, CRON_JOBS_SORT_BY);
          if (sortBy !== undefined) {
            listParams.sortBy = sortBy;
          }
          const sortDir = readEnumValue(params.sortDir, CRON_SORT_DIR);
          if (sortDir !== undefined) {
            listParams.sortDir = sortDir;
          }
          return jsonResult(fenceStoredRunTexts(await callGateway("cron.list", gatewayOpts, listParams)));
        }
        case "add": {
          // Flat-params recovery: non-frontier models (e.g. Grok) sometimes flatten
          // job properties to the top level alongside `action` instead of nesting
          // them inside `job`. When `params.job` is missing or empty, reconstruct
          // a synthetic job object from any recognised top-level job fields.
          if (
            !params.job ||
            (typeof params.job === "object" &&
              params.job !== null &&
              Object.keys(params.job as Record<string, unknown>).length === 0)
          ) {
            const JOB_KEYS: ReadonlySet<string> = new Set([
              "name",
              "schedule",
              "sessionTarget",
              "wakeMode",
              "payload",
              "delivery",
              "enabled",
              "description",
              "deleteAfterRun",
              "agentId",
              "sessionKey",
              "message",
              "text",
              "model",
              "thinking",
              "timeoutSeconds",
              "allowUnsafeExternalContent",
            ]);
            const synthetic: Record<string, unknown> = {};
            let found = false;
            for (const key of Object.keys(params)) {
              if (JOB_KEYS.has(key) && params[key] !== undefined) {
                synthetic[key] = params[key];
                found = true;
              }
            }
            // Only use the synthetic job if at least one meaningful field is present
            // (schedule, payload, message, or text are the minimum signals that the
            // LLM intended to create a job).
            if (
              found &&
              (synthetic.schedule !== undefined ||
                synthetic.payload !== undefined ||
                synthetic.message !== undefined ||
                synthetic.text !== undefined)
            ) {
              params.job = synthetic;
            }
          }

          if (!params.job || typeof params.job !== "object") {
            throw new Error("job required");
          }
          const job =
            normalizeCronJobCreate(params.job, {
              sessionContext: { sessionKey: opts?.agentSessionKey },
            }) ?? params.job;
          if (job && typeof job === "object") {
            const cfg = loadConfig();
            const { mainKey, alias } = resolveMainSessionAlias(cfg);
            const resolvedSessionKey = opts?.agentSessionKey
              ? resolveInternalSessionKey({ key: opts.agentSessionKey, alias, mainKey })
              : undefined;
            if (!("agentId" in job)) {
              const agentId = opts?.agentSessionKey
                ? resolveSessionAgentId({ sessionKey: opts.agentSessionKey, config: cfg })
                : undefined;
              if (agentId) {
                (job as { agentId?: string }).agentId = agentId;
              }
            }
            if (!("sessionKey" in job) && resolvedSessionKey) {
              (job as { sessionKey?: string }).sessionKey = resolvedSessionKey;
            }
            // Provenance is the runtime's to write, never the model's. The
            // gateway accepts a `createdBy` from this connection on the tool's
            // word alone -- no connection carries a channel identity to check it
            // against (`gateway/server-methods/cron.ts`) -- so a value the model
            // put in the job would mint the owner identity the elevation ladder
            // later resolves `allowFrom` against, straight through the guard the
            // wire-side check installs. Whatever was asked for is dropped and
            // replaced by the identity of the turn actually making the call.
            // Both halves or neither: an identity with no sender is not an
            // identity, and the session-key fallback handles that case.
            const turnProvider = opts?.turnProvider?.trim().toLowerCase();
            const turnSenderId = opts?.turnSenderId?.trim();
            delete (job as { createdBy?: CronJobCreatedBy }).createdBy;
            if (turnProvider && turnSenderId) {
              const accountId = opts?.turnAccountId?.trim();
              (job as { createdBy?: CronJobCreatedBy }).createdBy = {
                provider: turnProvider,
                senderId: turnSenderId,
                ...(accountId ? { accountId } : {}),
              };
            }
            // The session that made it, the same way: the one calling this tool,
            // never one the model named, nor null. A `sessionKey` it gives still
            // says where the job runs, and never stands in for its maker
            // (`agents/harness-permissions/job-maker.ts`).
            delete (job as { makerSessionKey?: string }).makerSessionKey;
            if (resolvedSessionKey) {
              (job as { makerSessionKey?: string }).makerSessionKey = resolvedSessionKey;
            }
            // A job is bound only to the chat setting it, a timer's callback as the
            // `timer` tool's are; the gateway refuses any other too (the review of
            // lane G, H1 and N1).
            const asked = job as { payload?: unknown; sessionKey?: unknown; sessionTarget?: unknown };
            if (isRecord(asked.payload)) {
              const targetRefusal = jobTargetRefusal({
                job: {
                  payload: { kind: asked.payload.kind } as CronJobCreate["payload"],
                  sessionKey: typeof asked.sessionKey === "string" ? asked.sessionKey : undefined,
                  sessionTarget: (typeof asked.sessionTarget === "string"
                    ? asked.sessionTarget
                    : "") as CronJobCreate["sessionTarget"],
                },
                operatorCaller: false,
                makerSessionKey: resolvedSessionKey,
              });
              if (targetRefusal) {
                throw new ToolInputError(targetRefusal);
              }
            }
          }

          if (
            opts?.agentSessionKey &&
            job &&
            typeof job === "object" &&
            "payload" in job &&
            (job as { payload?: { kind?: string } }).payload?.kind === "agentTurn"
          ) {
            const deliveryValue = (job as { delivery?: unknown }).delivery;
            const delivery = isRecord(deliveryValue) ? deliveryValue : undefined;
            const modeRaw = typeof delivery?.mode === "string" ? delivery.mode : "";
            const mode = modeRaw.trim().toLowerCase();
            if (mode === "webhook") {
              const webhookUrl = normalizeHttpWebhookUrl(delivery?.to);
              if (!webhookUrl) {
                throw new Error('delivery.mode="webhook" requires delivery.to to be a valid http(s) URL');
              }
              if (delivery) {
                delivery.to = webhookUrl;
              }
            }

            const hasTarget =
              (typeof delivery?.channel === "string" && delivery.channel.trim()) ||
              (typeof delivery?.to === "string" && delivery.to.trim());
            const shouldInfer =
              (deliveryValue == null || delivery) && (mode === "" || mode === "announce") && !hasTarget;
            if (shouldInfer) {
              const inferred = inferDeliveryFromSessionKey(opts.agentSessionKey);
              if (inferred) {
                (job as { delivery?: unknown }).delivery = {
                  ...delivery,
                  ...inferred,
                } satisfies CronDelivery;
              }
            }
          }

          const contextMessages =
            typeof params.contextMessages === "number" && Number.isFinite(params.contextMessages)
              ? params.contextMessages
              : 0;
          if (
            job &&
            typeof job === "object" &&
            "payload" in job &&
            (job as { payload?: { kind?: string; text?: string } }).payload?.kind === "systemEvent"
          ) {
            const payload = (job as { payload: { kind: string; text: string } }).payload;
            if (typeof payload.text === "string" && payload.text.trim()) {
              const contextLines = await buildReminderContextLines({
                agentSessionKey: opts?.agentSessionKey,
                gatewayOpts,
                contextMessages,
                callGatewayTool: callGateway,
              });
              if (contextLines.length > 0) {
                const baseText = stripExistingContext(payload.text);
                payload.text = `${baseText}${REMINDER_CONTEXT_MARKER}${contextLines.join("\n")}`;
              }
            }
          }
          // A callback's turn carries the origin of the turn setting it, as a
          // timer's does (`agents/turn-origin.ts`); an origin the job names is
          // replaced by that one, or dropped when the turn has none.
          if (isRecord(job) && isRecord(job.payload)) {
            const { origin: _named, ownerAuthorityWithheld: _namedWithheld, ...payload } = job.payload;
            const settingTurn = settingTurnOf(opts);
            // The operator's origin only from a turn positively inside: one whose origin only its chat's door gave, or
            // whose records would not read, records none, so the job runs outside (`originToRecord`, T-inside-rule).
            const settingOrigin = originToRecord(settingTurn);
            job.payload = {
              ...payload,
              ...(settingOrigin ? { origin: settingOrigin } : {}),
              ...(settingTurn?.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true } : {}),
            };
            // And the jobs that turn descends from, with their maker stamps: a job a scheduled turn makes is that
            // turn's work too, and its runs carry them (`cron/scheduled-lineage.ts`). Never the model's: what the
            // job named is dropped.
            delete (job as { parentJobs?: unknown }).parentJobs;
            delete (job as { parentJobMakers?: unknown }).parentJobMakers;
            Object.assign(job, parentLineageOf(settingTurn));
          }
          // A job's model outlasts one call, so it is a pin: an agent may put a
          // model the operator keeps out of automatic use on a job only with
          // the operator's yes (agents/model-pin-approval.ts).
          const jobModelRefusal = resolveAgentNotRoutableRefRefusal(
            isRecord(job) && isRecord(job.payload) ? job.payload.model : undefined,
            loadConfig(),
          );
          if (jobModelRefusal) {
            throw new Error(jobModelRefusal.message);
          }
          const verdict = confirmProgramModels(isRecord(job) ? job.payload : undefined);
          if (verdict && !verdict.ok) {
            return jsonResult({ status: verdict.error, error: verdict.error, message: verdict.message });
          }
          const created = await callGateway("cron.add", gatewayOpts, job);
          verdict?.recordConfirmed();
          spendAgentNotRoutableRefGrant(
            isRecord(job) && isRecord(job.payload) ? job.payload.model : undefined,
            loadConfig(),
          );
          const createdId = readNonEmptyString(created?.id);
          if (createdId) {
            try {
              await callGateway("project.entity.created", gatewayOpts, {
                entityType: "scheduled_task",
                entityId: createdId,
                projectId: readNonEmptyString(params.project_id) ?? readNonEmptyString(params.projectId),
                sessionKey: opts?.agentSessionKey,
              });
            } catch (error) {
              await callGateway("cron.remove", gatewayOpts, { id: createdId }).catch(() => undefined);
              throw error;
            }
          }
          return jsonResult(withCronResultsDestination(created));
        }
        case "update": {
          const id = readStringParam(params, "jobId") ?? readStringParam(params, "id");
          if (!id) {
            throw new Error("jobId required (id accepted for backward compatibility)");
          }

          // Flat-params recovery for patch
          if (
            !params.patch ||
            (typeof params.patch === "object" &&
              params.patch !== null &&
              Object.keys(params.patch as Record<string, unknown>).length === 0)
          ) {
            const PATCH_KEYS: ReadonlySet<string> = new Set([
              "name",
              "schedule",
              "payload",
              "delivery",
              "enabled",
              "description",
              "deleteAfterRun",
              "agentId",
              "sessionKey",
              "sessionTarget",
              "wakeMode",
              "failureAlert",
              "allowUnsafeExternalContent",
            ]);
            const synthetic: Record<string, unknown> = {};
            let found = false;
            for (const key of Object.keys(params)) {
              if (PATCH_KEYS.has(key) && params[key] !== undefined) {
                synthetic[key] = params[key];
                found = true;
              }
            }
            if (found) {
              params.patch = synthetic;
            }
          }

          if (!params.patch || typeof params.patch !== "object") {
            throw new Error("patch required");
          }
          const patch = normalizeCronJobPatch(params.patch) ?? params.patch;
          const patchModelRefusal = resolveAgentNotRoutableRefRefusal(
            isRecord(patch) && isRecord(patch.payload) ? patch.payload.model : undefined,
            loadConfig(),
          );
          if (patchModelRefusal) {
            throw new Error(patchModelRefusal.message);
          }
          const verdict = confirmProgramModels(isRecord(patch) ? patch.payload : undefined);
          if (verdict && !verdict.ok) {
            return jsonResult({ status: verdict.error, error: verdict.error, message: verdict.message });
          }
          // The session making the change, which becomes the maker of a job it reshapes (`agents/harness-permissions/job-maker.ts`).
          const { mainKey: updateMainKey, alias: updateAlias } = resolveMainSessionAlias(loadConfig());
          const editorSessionKey = opts?.agentSessionKey
            ? resolveInternalSessionKey({ key: opts.agentSessionKey, alias: updateAlias, mainKey: updateMainKey })
            : undefined;
          // And the jobs its turn descends from, with their stamps, which a job it reshapes takes on
          // (`cron/scheduled-lineage.ts`).
          const updated = await callGateway("cron.update", gatewayOpts, {
            id,
            patch,
            ...(editorSessionKey ? { makerSessionKey: editorSessionKey } : {}),
            ...parentLineageOf(settingTurnOf(opts)),
          });
          verdict?.recordConfirmed();
          spendAgentNotRoutableRefGrant(
            isRecord(patch) && isRecord(patch.payload) ? patch.payload.model : undefined,
            loadConfig(),
          );
          return jsonResult(fenceStoredRunTexts(withCronResultsDestination(updated)));
        }
        case "remove": {
          const id = readStringParam(params, "jobId") ?? readStringParam(params, "id");
          if (!id) {
            throw new Error("jobId required (id accepted for backward compatibility)");
          }
          const removed = await callGateway("cron.remove", gatewayOpts, { id });
          await callGateway("project.entity.deleted", gatewayOpts, {
            entityType: "scheduled_task",
            entityId: id,
          }).catch(() => undefined);
          return jsonResult(removed);
        }
        case "run": {
          const id = readStringParam(params, "jobId") ?? readStringParam(params, "id");
          if (!id) {
            throw new Error("jobId required (id accepted for backward compatibility)");
          }
          const runMode = params.runMode === "due" || params.runMode === "force" ? params.runMode : "force";
          return jsonResult(await callGateway("cron.run", gatewayOpts, { id, mode: runMode }));
        }
        case "runs": {
          const id = readStringParam(params, "jobId") ?? readStringParam(params, "id");
          const scope = readEnumValue(params.scope, CRON_RUNS_SCOPE);
          if (scope === "job" && !id) {
            throw new Error('jobId required when scope is "job"');
          }
          // Leave scope unset when not explicitly chosen: the runtime infers
          // "job" when an id is present and "all" when it is not.
          const runsParams: Record<string, unknown> = {};
          if (id) {
            runsParams.id = id;
          }
          if (scope !== undefined) {
            runsParams.scope = scope;
          }
          const limit = readFiniteInt(params.limit);
          if (limit !== undefined) {
            runsParams.limit = limit;
          }
          const offset = readFiniteInt(params.offset);
          if (offset !== undefined) {
            runsParams.offset = offset;
          }
          const query = readNonEmptyString(params.query);
          if (query !== undefined) {
            runsParams.query = query;
          }
          const sortDir = readEnumValue(params.sortDir, CRON_SORT_DIR);
          if (sortDir !== undefined) {
            runsParams.sortDir = sortDir;
          }
          const status = readEnumValue(params.status, CRON_RUNS_STATUS_FILTER);
          if (status !== undefined) {
            runsParams.status = status;
          }
          const statuses: CronRunStatusValue[] | undefined = readEnumArray(params.statuses, CRON_RUN_STATUS_VALUES);
          if (statuses !== undefined) {
            runsParams.statuses = statuses;
          }
          const deliveryStatus = readEnumValue(params.deliveryStatus, CRON_DELIVERY_STATUS_VALUES);
          if (deliveryStatus !== undefined) {
            runsParams.deliveryStatus = deliveryStatus;
          }
          const deliveryStatuses: CronDeliveryStatusValue[] | undefined = readEnumArray(
            params.deliveryStatuses,
            CRON_DELIVERY_STATUS_VALUES,
          );
          if (deliveryStatuses !== undefined) {
            runsParams.deliveryStatuses = deliveryStatuses;
          }
          return jsonResult(fenceStoredRunTexts(await callGateway("cron.runs", gatewayOpts, runsParams)));
        }
        case "wake": {
          const text = readStringParam(params, "text", { required: true });
          const mode = params.mode === "now" || params.mode === "next-sentry" ? params.mode : "next-sentry";
          return jsonResult(await callGateway("wake", gatewayOpts, { mode, text }, { expectFinal: false }));
        }
        case "disable-self": {
          // Self-disable for poll-watchers (gap G1). Resolve the calling job from
          // the run's own session key so no hardcoded id is needed, then disable
          // it via the existing cron.update RPC.
          const jobId = resolveCallingCronJobId(opts?.agentSessionKey);
          if (!jobId) {
            throw new Error(
              'disable-self is only valid from inside a cron job run; the calling job id could not be resolved from the session key. Use action:"update" with an explicit jobId instead.',
            );
          }
          return jsonResult(
            fenceStoredRunTexts(
              await callGateway("cron.update", gatewayOpts, {
                id: jobId,
                patch: { enabled: false },
              }),
            ),
          );
        }
        case "watch-state": {
          // Durable change detection for poll-watchers (gap G4). Compare the
          // current observed value against the last recorded one for this job and
          // (by default) record the new value. Only the hash is stored.
          const jobId = resolveCallingCronJobId(opts?.agentSessionKey);
          if (!jobId) {
            throw new Error(
              "watch-state is only valid from inside a cron job run; the calling job id could not be resolved from the session key.",
            );
          }
          // An empty/whitespace observed value is a legitimate watch state (e.g.
          // "no error line" or an empty API list), so require the key to be
          // present but allow an empty value and do not trim (whitespace can be
          // significant to a change). G4.
          const value = readStringParam(params, "value", {
            required: true,
            allowEmpty: true,
            trim: false,
          });
          const key = readNonEmptyString(params.key);
          const update = params.update !== false;
          const cfg = loadConfig();
          const result = await compareWatchState({
            filePath: resolveCronWatchStatePath(cfg.cron?.store),
            jobId,
            key,
            value,
            update,
          });
          return jsonResult(result);
        }
        case "attempt": {
          // Agent-driven bounded retries: bump this job's durable attempt counter
          // (incremented atomically server-side) and read back the count. Pass
          // `max` to also get `exhausted: count >= max`. Counter is real job
          // state, NOT counted from the transcript (an isolated run starts empty).
          const jobId = resolveCallingCronJobId(opts?.agentSessionKey);
          if (!jobId) {
            throw new Error(
              "attempt is only valid from inside a cron job run; the calling job id could not be resolved from the session key.",
            );
          }
          const max =
            typeof params.max === "number" && Number.isFinite(params.max) ? Math.floor(params.max) : undefined;
          const attemptParams: Record<string, unknown> = { id: jobId };
          if (max !== undefined) {
            attemptParams.max = max;
          }
          return jsonResult(await callGateway("cron.attempt", gatewayOpts, attemptParams));
        }
        case "reset-attempts": {
          const jobId = resolveCallingCronJobId(opts?.agentSessionKey);
          if (!jobId) {
            throw new Error(
              "reset-attempts is only valid from inside a cron job run; the calling job id could not be resolved from the session key.",
            );
          }
          return jsonResult(await callGateway("cron.resetAttempts", gatewayOpts, { id: jobId }));
        }
        case "reschedule-self": {
          // Change THIS job's own cadence (e.g. fast then slow). Exactly one of
          // every / at / cron / rules; routed through the existing cron.update RPC, which
          // recomputes the next fire and re-arms the timer.
          const jobId = resolveCallingCronJobId(opts?.agentSessionKey);
          if (!jobId) {
            throw new Error(
              'reschedule-self is only valid from inside a cron job run; the calling job id could not be resolved from the session key. Use action:"update" with an explicit jobId instead.',
            );
          }
          const atRaw = readStringParam(params, "at");
          const cronRaw = readStringParam(params, "cron");
          const everyProvided = params.every !== undefined && params.every !== null && params.every !== "";
          const everyMs = everyProvided ? parseEveryMs(params.every) : undefined;
          if (everyProvided && everyMs === undefined) {
            throw new Error(
              'invalid every for reschedule-self; use a duration like "30s", "5m", "1h" or a number of milliseconds',
            );
          }
          // Clock times come as rules, or as one rule inline (`times`, optional
          // `days`); the normalizer turns either into the stored rules.
          const rulesProvided = Array.isArray(params.rules) && params.rules.length > 0;
          const timesProvided =
            (Array.isArray(params.times) && params.times.length > 0) ||
            (typeof params.times === "string" && params.times.trim() !== "");
          const chosen = [
            everyMs !== undefined,
            Boolean(atRaw),
            Boolean(cronRaw),
            rulesProvided || timesProvided,
          ].filter(Boolean).length;
          if (chosen !== 1 || (rulesProvided && timesProvided)) {
            throw new Error("reschedule-self requires exactly one of every / at / cron / rules");
          }
          if (params.days !== undefined && !timesProvided) {
            throw new Error(
              'days goes inside a rule: reschedule-self{rules:[{days:["mon"],times:["14:00"]}]} (or with inline times)',
            );
          }
          const tz = readStringParam(params, "tz");
          let schedule: Record<string, unknown>;
          if (everyMs !== undefined) {
            schedule = { kind: "every", everyMs };
          } else if (cronRaw) {
            schedule = { kind: "cron", expr: cronRaw, ...(tz ? { tz } : {}) };
          } else if (rulesProvided || timesProvided) {
            schedule = {
              kind: "times",
              ...(rulesProvided
                ? { rules: params.rules }
                : { times: params.times, ...(params.days !== undefined ? { days: params.days } : {}) }),
              ...(tz ? { tz } : {}),
            };
          } else {
            schedule = { kind: "at", at: atRaw };
          }
          const patch = normalizeCronJobPatch({ schedule }) ?? { schedule };
          return jsonResult(fenceStoredRunTexts(await callGateway("cron.update", gatewayOpts, { id: jobId, patch })));
        }
        case "delete-self": {
          // Terminal action for a self-managing job: remove it entirely (stop on
          // success, or give up once the retry budget is exhausted). Complements
          // disable-self, which leaves the job in the list disabled.
          const jobId = resolveCallingCronJobId(opts?.agentSessionKey);
          if (!jobId) {
            throw new Error(
              'delete-self is only valid from inside a cron job run; the calling job id could not be resolved from the session key. Use action:"remove" with an explicit jobId instead.',
            );
          }
          return jsonResult(await callGateway("cron.remove", gatewayOpts, { id: jobId }));
        }
        default:
          throw new Error(`Unknown action: ${action}`);
      }
    },
  };
}
