/**
 * Converts raw runtime `chat.history` messages into `ThreadMessageLike`
 * objects that assistant-ui can render with full rich content support
 * (reasoning, tool calls, tool results).
 */

import { readUiResponseStamp } from "@/components/ui-cards/chat/uiResponseEntry";
import { readModelInitiatedBy, type ModelInitiatedBy } from "@/lib/modelInitiatedBy";
import { wrapSayBlock } from "@/components/assistant-ui/thread/parsing";
import { quoteSpokenParagraphs } from "./audio-say-quote";
import { parseAssistantTaggedText } from "./sanitize-text";
import { parseCallerSenderLabel, type CallerSender } from "@/lib/telephony-calls";
import { localSourceKey, readLocalSource, type UiLocalSource } from "@/lib/localSources";
import { extractAttachmentManifest } from "./chat-attachment-store";
import { isForgeBootstrapMessage } from "./forgeBootstrap";
import { LEGACY_TRANSCRIPT_KEYS } from "./legacy-transcript-keys";
import { isAbortNoticeText } from "./abort-notice";
import { collapseInterruptionNotices, silenceUnreadableFailedFragments } from "./interrupted-turn-rows";
import { drawsNothingForOperator } from "./system-entry-visibility";
import { collapseCompactionSettingsNotices } from "./settings-notices";
import { isHiddenKickoffMessage } from "./hiddenKickoff";
import {
  CHAT_IMPORT_ENTRY_TYPE,
  IMPORTED_REPLY_PROVIDER,
  readImportedFrom,
  readImportSource,
  type UiImportedFrom,
} from "./imported-reply";
import { readScheduledTaskPost, SCHEDULED_TASK_POST_FIELD, type UiScheduledTaskPost } from "./scheduled-task-post";
import { isScheduledToolsLoadResult, isValidToolsLoadedMarker, unwrapToolsLoadCall } from "./tools-loaded";
import { isToolResultOmission, type ToolResultOmission } from "./tool-result-omission";
import {
  readTeamChatRemoteAuthor,
  type UiTeamChatRemoteAuthor,
} from "./remoteAuthorPresentation";
import {
  isChatHistoryOversizedPlaceholder,
  type ChatHistoryOmission,
} from "./chat-history-omission";
import {
  COMPACTION_STATUS_STATES as UI_COMPACTION_STATUS_STATES,
  deriveCompactionEpisode,
  isCompactionStatusState,
  isOpenCompactionState,
  type CompactionCompletion,
  type CompactionEpisode,
  type CompactionStatusEdge,
  type LiveCompaction,
} from "./compaction-episode";

// ---------------------------------------------------------------------------
// Runtime types (matches the shapes returned by `chat.history`)
// ---------------------------------------------------------------------------

export type ChatContentBlock = {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  arguments?: string | Record<string, unknown>;
  tool_use_id?: string;
  content?: string | ChatContentBlock[];
  is_error?: boolean;
  [key: string]: unknown;
};

export type AssistantUsageCoreBuckets = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
};

export type AssistantUsageBuckets = AssistantUsageCoreBuckets & {
  /** Set when one reply folded several model calls (tool steps): how many.
   *  The four buckets above are then sums over every call. */
  calls?: number;
  /** The final call's own buckets when a reply folded several. Its input +
   *  cacheRead + cacheWrite is the prompt the model last saw, which the
   *  summed buckets cannot say: five calls of a 48k prompt sum to 112k of
   *  paid input and read as one 112k prompt (operator, 2026-09-16). */
  last?: AssistantUsageCoreBuckets;
};

export type AssistantUsageAccounting = {
  version: 1;
  epoch: number;
  sinceCompaction: Required<AssistantUsageCoreBuckets>;
};

export type HiddenSyntheticInputKind = "hidden-kickoff" | "forge-bootstrap";

/** The completed entry's diagnostics; owned by the episode lib, named here for its existing importers. */
export type UiCompactionCompletion = CompactionCompletion;

export type UiCompactionMarker = {
  id?: string;
  completion?: UiCompactionCompletion;
  /**
   * The fold key of the lifecycle episode this boundary was paired with: the
   * operation id when the lifecycle carries one, else `entry:<id>` of the
   * completed edge it was paired with (transcripts older than the join key).
   * The episode fold uses it to claim the marker for the episode's own
   * component, so one compaction never draws two result badges.
   */
  episodeKey?: string;
};

/** Durable transcript coordinates carried by each raw record. One rendered
 * card can contain several locators after tool-result and assistant merging. */
export type TranscriptEntryLocator = {
  entryId: string;
  entryTs?: number;
  turnNo?: number;
};

export function classifyHiddenSyntheticInput(
  text: string,
): HiddenSyntheticInputKind | undefined {
  if (isHiddenKickoffMessage(text)) return "hidden-kickoff";
  if (isForgeBootstrapMessage(text)) return "forge-bootstrap";
  return undefined;
}

export type RawChatMessage = {
  role: "user" | "assistant" | "system" | "toolResult";
  content: string | ChatContentBlock[];
  createdAt?: Date;
  timestamp?: string | number;
  /** Optimistic-only state for voice recordings awaiting runtime transcription. */
  voiceTranscriptionPending?: boolean;
  /**
   * The card press this row records (private-repo/1p/plans/ui-cards/details/build-seams.md S5), carried to
   * the message's metadata as `uiResponse`: on the browser's preview of a press
   * it sent, so the row draws as the answer chip from its first frame, and on
   * the runtime's durable row, lifted from the press stamp the doors wrote
   * (`__playerOne.uiResponse`). Only a row with it draws as an answer
   * (components/ui-cards/chat/UiResponseCard.tsx); a marker in a row's words
   * alone never does.
   */
  uiResponse?: { uiId: string; action: string; round: number; revision: number; values?: Record<string, unknown>; context?: Record<string, unknown> };
  /** Stable message identity used for merge-by-ID in useChatSync.
   *  Server messages derive this from `__playerOne.id` or `__playerOne.seq`.
   *  Optimistic (client-side) messages use a client-generated UUID. */
  messageId?: string;
  /** Player One toolResult messages carry these at the message level. */
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  /** Structured display state for a tool result omitted from bounded history. */
  toolResultOmission?: ToolResultOmission;
  /** Structured display state for a non-tool message omitted from bounded history. */
  historyOmission?: ChatHistoryOmission;
  /** Model id used for this assistant message (e.g. "<model>"). */
  model?: string;
  /** Provider used for this assistant message (e.g. "anthropic", "openai-codex"). */
  provider?: string;
  /**
   * A line of a remote live voice call (Fast voice): a provider's voice model
   * talked with the operator, not the agent. The runtime stores who spoke and
   * the provider and model that served the call on every such row
   * (`runtime/src/voice/remote-live-voice.ts`), so the voice model's lines are
   * drawn as that provider after a reload as much as live.
   */
  remoteLiveVoice?: UiRemoteLiveVoice;
  /**
   * A reply brought in from another assistant (`lib/imported-reply.ts`): the
   * product wrote it, not the agent, so it is drawn under that product's name.
   */
  importedFrom?: UiImportedFrom;
  /**
   * The scheduled task that posted this agent row into its chat
   * (`lib/scheduled-task-post.ts`): drawn with the task's name, and never
   * folded into the reply before it.
   */
  scheduledTask?: UiScheduledTaskPost;
  /** Token usage for this assistant message. */
  usage?: AssistantUsageBuckets;
  /** Version-gated cumulative usage emitted only for supported new sessions. */
  usageAccounting?: AssistantUsageAccounting;
  /**
   * Set when this assistant message is the output of an attempt that did not
   * finish: the provider errored mid-generation (`stopReason: "error"`) or the
   * turn was aborted (`stopReason: "aborted"`).
   *
   * The partial is kept in the durable transcript deliberately, for diagnosis
   * and for this surface, so the reader has to be able to see that it is the
   * fragment of a failed attempt and not an answer. Without that, a retry's
   * answer sits beside the fragment it replaced -- the same question answered
   * twice in slightly different words, with nothing saying which is
   * authoritative (#510).
   */
  failedAttempt?: { reason: "error" | "aborted" };
  /**
   * The tail of this row is the live streaming overlay, so its last text may
   * still be arriving. Absent once the durable rows hold everything: the
   * progress line reads a complete answer under a run that goes on as "In
   * progress" rather than as the answer still being written.
   */
  liveTail?: boolean;
  /**
   * Transcript sequence number(s) from `__playerOne.seq`.
   * Single value for unmerged messages; multiple when tool-result pairing or
   * consecutive-assistant merging collapses several raw messages into one.
   */
  transcriptSeqs?: number[];
  /** Exact entry coordinates represented by this rendered record. */
  entryLocators?: TranscriptEntryLocator[];
  /**
   * Transcript seqs of hidden/skipped messages (e.g. the `[[oc:hidden-kickoff]]`
   * at seq 1) folded onto the nearest rendered entry. NOT used for delete/rewind
   * addressing -- only for the load-older pagination floor (minTranscriptSeq), so
   * a hidden first message doesn't make `hasMoreOlder` stick true forever.
   */
  coveredSeqs?: number[];
  /** Client-generated UUID carried in structured metadata (legacy comments remain readable). */
  clientId?: string;
  /** Delivery receipts carried by hidden synthetic user inputs folded into this
   *  visible row. They retire durable browser-outbox entries without rendering
   *  the synthetic input itself. */
  coveredClientIds?: string[];
  /** One-shot hidden input kinds represented by this row. A completed input in
   *  another browser retires an equivalent stale local outbox entry. */
  coveredHiddenInputs?: HiddenSyntheticInputKind[];
  /** True when the external provider reports that this turn used its native Reply action. */
  replyToMessage?: boolean;
  /**
   * Set when this is a compaction boundary marker (runtime emits a system
   * message tagged `__playerOne.kind:"compaction"`). `id` is the compaction
   * entry id, used to lazily match its durable `chat.reports.list` report.
   */
  compaction?: UiCompactionMarker;
  /**
   * Set when this is a system entry (error / limit / restart / notice) the
   * runtime tagged `__playerOne.kind:"system"`. Carries the typed metadata so the
   * converter routes it to the SystemNoticeCard instead of a plain user bubble.
   * See player-one/src/sessions/system-entry.ts.
   */
  system?: UiSystemEntryMeta;
  /**
   * The compaction episode this row anchors, folded from every status entry
   * that joins to it. Present only on the row the episode fold kept -- the
   * episode's first edge -- so the rendered component keeps one identity across
   * `requested -> running -> completed` instead of remounting at each phase.
   */
  compactionEpisode?: CompactionEpisode;
  /**
   * Set when this is a mid-conversation model switch (runtime emits a system
   * message tagged `__playerOne.kind:"model_change"` for transcript model_change
   * records after conversation has begun). Rendered as a "Switched to <model>"
   * divider; `thinkingLevel` is the effort level in effect at the switch, so
   * the divider reads "Switched to <model> · <level>" (a simultaneous effort
   * change is folded into this marker by the runtime readers).
   */
  modelChange?: {
    provider?: string;
    modelId?: string;
    credentialType?: string;
    /** Set only when the agent (#331) or Auto chose the model, never the operator. */
    initiatedBy?: ModelInitiatedBy;
    thinkingLevel?: string;
  };
  /**
   * Set when this is a mid-conversation effort (thinking level) switch
   * (`__playerOne.kind:"thinking_level_change"`). Rendered as an
   * "Effort <level>" wavy divider, the effort twin of modelChange.
   */
  thinkingChange?: { level?: string };
  /**
   * Set when this user-role message is team chat: another agent sent it into
   * this session (sessions_send / A2A reply steps). The runtime stamps the
   * stored message with `provenance.kind === "inter_session"`; role stays
   * "user" so the model treats it as input, but it is NOT operator content.
   * The converter carries it so the thread renders a team-chat card instead
   * of an operator bubble (customer-reported mis-attribution, 2026-07-09).
   */
  interSession?: {
    sourceSessionKey?: string;
    sourceChannel?: string;
    sourceTool?: string;
  };
  /**
   * Set when this user-role message came from a peer on ANOTHER instance
   * (runtime `provenance.kind === "remote_peer"`).
   *
   * A fourth provenance kind rather than a reuse of `inter_session`, because
   * that one means "another LOCAL agent sent this" and a peer is not a local
   * session. The UI's reason for lifting it is narrower and absolute: a
   * user-role row the local human did not type must never take the operator's
   * own bubble, whatever else is or is not known about it. `author` is the same
   * block a thread record carries, and is absent when authorship would not read.
   */
  remotePeer?: {
    author?: UiTeamChatRemoteAuthor;
    sourceChannel?: string;
    sourceTool?: string;
  };
  /**
   * Set when this user-role message came from a local source that is not a
   * person (`lib/localSources`): never the operator's bubble, named by the
   * row's stored provenance.
   */
  localSource?: UiLocalSource;
  /** First-class agent-to-agent transcript metadata. Present on both incoming
   *  and outgoing records, regardless of stored message role. */
  teamChat?: UiTeamChatRecord;
  /**
   * Set when this user-role message is a telephone caller's turn: the runtime
   * stamps `senderLabel` ("Caller (<number>)", or "Caller" when withheld) on
   * the stored message after stripping the untrusted-sender envelope
   * (runtime/src/gateway/chat-sanitize.ts). Rendered as the caller entry,
   * never as an operator bubble.
   */
  caller?: CallerSender;
};

export type UiTeamChatRecord = {
  threadId: string;
  replyId?: string;
  replyTo?: string[];
  fromAgentId: string;
  fromSessionKey: string;
  toAgentId: string;
  toSessionKey?: string;
  deliveryMode: "wake" | "next-turn";
  direction: "incoming" | "outgoing" | "notice";
  runId?: string;
  jobId?: string;
  taskId?: string;
  chain?: {
    id: string;
    hop: number;
  };
  /**
   * Present only when the sender is on another instance: who actually spoke.
   *
   * The runtime converts the A2A envelope into this block once, at the ingress
   * (`runtime/src/a2a/conversation/authorship.ts`), so nothing here parses a
   * protocol shape. Absent means an ordinary local teammate message OR a remote
   * message whose authorship could not be read, and both render the same
   * honest way: as the agent the record already names.
   */
  remoteAuthor?: UiTeamChatRemoteAuthor;
  /**
   * Who an OUTGOING send to another instance went to: the other side's latest
   * speaker when the send was written. Only ever drawn, beside the send; never
   * read as the sender, which is `remoteAuthor`'s job. Absent on older rows.
   */
  remoteRecipient?: UiTeamChatRemoteAuthor;
};

/** UI-side mirror of the runtime's SystemEntryMeta (kept loose -- the UI only
 *  renders it, so `type` stays a string rather than the runtime's union). */
export type UiSystemEntryMeta = {
  type: string;
  severity: "info" | "warn" | "error";
  forwardToModel?: boolean;
  rollupKey?: string;
  data?: Record<string, unknown>;
};

/** Read + lightly validate the `__playerOne.system` meta a system entry carries. */
function readSystemEntryMeta(value: unknown): UiSystemEntryMeta | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  if (typeof r.type !== "string") return undefined;
  const severity =
    r.severity === "warn" || r.severity === "error" || r.severity === "info" ? r.severity : "info";
  return {
    type: r.type,
    severity,
    forwardToModel: typeof r.forwardToModel === "boolean" ? r.forwardToModel : undefined,
    rollupKey: typeof r.rollupKey === "string" ? r.rollupKey : undefined,
    data:
      r.data && typeof r.data === "object" && !Array.isArray(r.data)
        ? (r.data as Record<string, unknown>)
        : undefined,
  };
}

export type UiRemoteLiveVoice = {
  speaker: "operator" | "voice-model";
  /** The provider that served the call, e.g. "openai". */
  provider: string;
  model?: string;
};

export function readRemoteLiveVoice(value: unknown): UiRemoteLiveVoice | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const speaker =
    record.speaker === "operator" || record.speaker === "voice-model" ? record.speaker : undefined;
  const provider = typeof record.provider === "string" ? record.provider.trim() : "";
  if (!speaker || !provider) return undefined;
  const model = typeof record.model === "string" && record.model.trim() ? record.model.trim() : undefined;
  return { speaker, provider, ...(model ? { model } : {}) };
}

function readTeamChatRecord(value: unknown): UiTeamChatRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const required = [record.threadId, record.fromAgentId, record.fromSessionKey, record.toAgentId];
  if (required.some((item) => typeof item !== "string" || !item.trim())) return undefined;
  if (record.deliveryMode !== "wake" && record.deliveryMode !== "next-turn") return undefined;
  if (
    record.direction !== "incoming" &&
    record.direction !== "outgoing" &&
    record.direction !== "notice"
  ) {
    return undefined;
  }
  const optionalString = (item: unknown) =>
    typeof item === "string" && item.trim() ? item.trim() : undefined;
  const replyTo = Array.isArray(record.replyTo)
    ? [
        ...new Set(
          record.replyTo.map(optionalString).filter((item): item is string => Boolean(item)),
        ),
      ]
    : undefined;
  const rawChain =
    record.chain && typeof record.chain === "object" && !Array.isArray(record.chain)
      ? (record.chain as Record<string, unknown>)
      : undefined;
  const chainId = optionalString(rawChain?.id);
  const chainHop = rawChain?.hop;
  const chain =
    chainId && typeof chainHop === "number" && Number.isSafeInteger(chainHop) && chainHop >= 1
      ? { id: chainId, hop: chainHop }
      : undefined;
  return {
    threadId: (record.threadId as string).trim(),
    replyId: optionalString(record.replyId),
    replyTo: replyTo?.length ? replyTo : undefined,
    fromAgentId: (record.fromAgentId as string).trim(),
    fromSessionKey: (record.fromSessionKey as string).trim(),
    toAgentId: (record.toAgentId as string).trim(),
    toSessionKey: optionalString(record.toSessionKey),
    deliveryMode: record.deliveryMode,
    direction: record.direction,
    runId: optionalString(record.runId),
    jobId: optionalString(record.jobId),
    taskId: optionalString(record.taskId),
    chain,
    remoteAuthor: readTeamChatRemoteAuthor(record.remoteAuthor),
    remoteRecipient: readTeamChatRemoteAuthor(record.remoteRecipient),
  };
}

function readUsageLedger(value: unknown): AssistantUsageAccounting | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const ledger = value as Record<string, unknown>;
  if (ledger.version !== 1 || !Number.isSafeInteger(ledger.epoch) || (ledger.epoch as number) < 0) {
    return undefined;
  }
  if (
    !ledger.sinceCompaction ||
    typeof ledger.sinceCompaction !== "object" ||
    Array.isArray(ledger.sinceCompaction)
  ) {
    return undefined;
  }
  const raw = ledger.sinceCompaction as Record<string, unknown>;
  const keys = ["input", "output", "cacheRead", "cacheWrite"] as const;
  if (keys.some((key) => !Number.isSafeInteger(raw[key]) || (raw[key] as number) < 0)) {
    return undefined;
  }
  return {
    version: 1,
    epoch: ledger.epoch as number,
    sinceCompaction: {
      input: raw.input as number,
      output: raw.output as number,
      cacheRead: raw.cacheRead as number,
      cacheWrite: raw.cacheWrite as number,
    },
  };
}

function finiteUsageValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Normalise provider usage into exclusive uncached/cache buckets. OpenAI's
 * nested token-detail shapes report prompt input inclusively, while Pi's flat
 * `input`/`inputTokens` shapes are already exclusive. */
function readAssistantUsage(value: unknown): AssistantUsageBuckets | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const rawInput = finiteUsageValue(
    raw.input ?? raw.inputTokens ?? raw.input_tokens ?? raw.promptTokens ?? raw.prompt_tokens,
  );
  const inputDetails =
    raw.input === undefined && raw.inputTokens === undefined && raw.input_tokens !== undefined
      ? raw.input_tokens_details
      : raw.input === undefined &&
          raw.inputTokens === undefined &&
          raw.input_tokens === undefined &&
          raw.promptTokens === undefined &&
          raw.prompt_tokens !== undefined
        ? raw.prompt_tokens_details
        : undefined;
  const details =
    inputDetails && typeof inputDetails === "object" && !Array.isArray(inputDetails)
      ? (inputDetails as Record<string, unknown>)
      : undefined;
  const inclusiveCacheRead = finiteUsageValue(details?.cached_tokens) ?? 0;
  const inclusiveCacheWrite = finiteUsageValue(details?.cache_write_tokens) ?? 0;
  const input =
    rawInput === undefined
      ? undefined
      : Math.max(0, rawInput - inclusiveCacheRead - inclusiveCacheWrite);
  const output = finiteUsageValue(
    raw.output ??
      raw.outputTokens ??
      raw.output_tokens ??
      raw.completionTokens ??
      raw.completion_tokens,
  );
  const cacheRead = finiteUsageValue(
    raw.cacheRead ??
      raw.cache_read ??
      raw.cache_read_input_tokens ??
      raw.cached_tokens ??
      (raw.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens ??
      (raw.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens,
  );
  const cacheWrite = finiteUsageValue(
    raw.cacheWrite ??
      raw.cache_write ??
      raw.cache_creation_input_tokens ??
      (raw.prompt_tokens_details as Record<string, unknown> | undefined)?.cache_write_tokens ??
      (raw.input_tokens_details as Record<string, unknown> | undefined)?.cache_write_tokens,
  );
  const usage = { input, output, cacheRead, cacheWrite };
  if (!Object.values(usage).some((part) => part !== undefined)) return undefined;
  // A row that stands for several model calls says how many (a coding harness's last reply row, which carries what
  // its whole turn spent; its other rows say none). A row that says nothing is one call.
  const calls = finiteUsageValue(raw.calls);
  return calls !== undefined ? { ...usage, calls: Math.floor(calls) } : usage;
}

/**
 * The usage a raw assistant message shows in its reply's footer: its `usage`, or, for a coding harness's last reply row
 * of a turn, what the turn's model calls added up to (`harnessTurnUsage`, a field of its own since the row's `usage` is
 * none; `runtime/src/sessions/harness-turn-usage.ts`).
 */
function readReplyUsage(msg: Record<string, unknown>): AssistantUsageBuckets | undefined {
  return readAssistantUsage(msg.harnessTurnUsage) ?? readAssistantUsage(msg.usage);
}

/** Per-message metadata that `chat.history` / `chat.history.page` attach via
 *  `__playerOne` plus the assistant `model`/`usage` fields. */
export interface SeedMessageMeta {
  /** Stable id (`__playerOne.id`, else `seq:<n>`) for useChatSync's merge-by-id. */
  messageId?: string;
  transcriptSeqs?: number[];
  entryLocators?: TranscriptEntryLocator[];
  clientId?: string;
  replyToMessage?: boolean;
  model?: string;
  provider?: string;
  usage?: RawChatMessage["usage"];
  usageAccounting?: AssistantUsageAccounting;
  /** Compaction boundary marker, so a seeded `system` row renders the divider
   *  from the first paint instead of popping in on the later fetch. */
  compaction?: UiCompactionMarker;
  /** Model-switch marker, same first-paint rationale as `compaction`. */
  modelChange?: {
    provider?: string;
    modelId?: string;
    credentialType?: string;
    /** Set only when the agent (#331) or Auto chose the model, never the operator. */
    initiatedBy?: ModelInitiatedBy;
    thinkingLevel?: string;
  };
  /** Effort-switch marker, same first-paint rationale as `modelChange`. */
  thinkingChange?: { level?: string };
}

/**
 * Extract the seq / id / model / usage a raw runtime history message carries.
 * Mirrors the extraction in useChatSync's `mapRawChatMessages` so a *seeded*
 * first paint keys (via `transcriptSeqs`) and footers (via `model`/`usage`)
 * identically to the polled `chat.history` fetch. Without this the seed paints
 * with positional ids and no model footer, then the fetch flips every id to
 * `msg-seq-*` -- remounting the whole list and popping the footer in (the
 * open-time "jitter"). Shared by every seed builder so they can't diverge.
 */
export function extractSeedMeta(msg: Record<string, unknown>): SeedMessageMeta {
  const meta: SeedMessageMeta = {};
  const oc = msg.__playerOne as
    | {
        seq?: number;
        id?: string;
        ts?: number;
        turnNo?: number;
        kind?: string;
        provider?: string;
        modelId?: string;
        credentialType?: string;
        initiatedBy?: string;
        thinkingLevel?: string;
        clientMessageId?: string;
        replyToMessage?: boolean;
        usageLedger?: unknown;
      }
    | undefined;
  if (typeof oc?.seq === "number") {
    meta.transcriptSeqs = [oc.seq];
    meta.messageId = typeof oc.id === "string" ? oc.id : `seq:${oc.seq}`;
  }
  const entryLocator = readTranscriptEntryLocator(oc);
  if (entryLocator) meta.entryLocators = [entryLocator];
  const clientId =
    typeof oc?.clientMessageId === "string" && oc.clientMessageId.trim()
      ? oc.clientMessageId.trim()
      : typeof msg.clientMessageId === "string" && msg.clientMessageId.trim()
        ? msg.clientMessageId.trim()
        : undefined;
  if (clientId) meta.clientId = clientId;
  if (oc?.replyToMessage === true || msg.replyToMessage === true) {
    meta.replyToMessage = true;
  }
  if (oc?.kind === "compaction") {
    meta.compaction = { id: typeof oc.id === "string" ? oc.id : undefined };
  }
  if (oc?.kind === "model_change") {
    meta.modelChange = {
      provider: typeof oc.provider === "string" ? oc.provider : undefined,
      modelId: typeof oc.modelId === "string" ? oc.modelId : undefined,
      credentialType: typeof oc.credentialType === "string" ? oc.credentialType : undefined,
      initiatedBy: readModelInitiatedBy(oc.initiatedBy),
      thinkingLevel: typeof oc.thinkingLevel === "string" ? oc.thinkingLevel : undefined,
    };
  }
  if (oc?.kind === "thinking_level_change") {
    meta.thinkingChange = {
      level: typeof oc.thinkingLevel === "string" ? oc.thinkingLevel : undefined,
    };
  }
  if (msg.role === "assistant") {
    if (typeof msg.model === "string" && msg.model) meta.model = msg.model;
    if (typeof msg.provider === "string" && msg.provider) meta.provider = msg.provider;
    meta.usage = readReplyUsage(msg);
    meta.usageAccounting = readUsageLedger(oc?.usageLedger);
  }
  return meta;
}

/** The durable transcript id of a row, when it has one. */
function readTranscriptEntryId(message: RawChatMessage): string | undefined {
  const entryId = message.entryLocators?.[0]?.entryId;
  return typeof entryId === "string" && entryId.trim() ? entryId.trim() : undefined;
}

function readTranscriptEntryLocator(
  value: { id?: unknown; ts?: unknown; turnNo?: unknown } | undefined,
): TranscriptEntryLocator | undefined {
  const entryId = typeof value?.id === "string" ? value.id.trim() : "";
  if (!entryId) return undefined;
  const entryTs =
    typeof value?.ts === "number" && Number.isSafeInteger(value.ts) && value.ts >= 0
      ? value.ts
      : undefined;
  const turnNo =
    typeof value?.turnNo === "number" && Number.isSafeInteger(value.turnNo) && value.turnNo > 0
      ? value.turnNo
      : undefined;
  return {
    entryId,
    ...(entryTs === undefined ? {} : { entryTs }),
    ...(turnNo === undefined ? {} : { turnNo }),
  };
}

function mergeEntryLocators(
  ...groups: Array<readonly TranscriptEntryLocator[] | undefined>
): TranscriptEntryLocator[] {
  const merged: TranscriptEntryLocator[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const locator of group ?? []) {
      const key = `${locator.entryId}\u0000${locator.entryTs ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(locator);
    }
  }
  return merged;
}

/** Hidden machine markers retained for legacy transcripts and site context. */
function stripHiddenMarkers(text: string): string {
  return text
    .replace(/\n?<!-- clientId:[\w-]+ -->/, "")
    .replace(/\n*<!-- site-context: .*? -->/gs, "");
}

/**
 * Model-facing team-chat delivery block, as composed by the runtime's
 * buildTeamChatModelText:
 *
 *   [Team chat: message from agent "X", not the operator]
 *   [thread=<id> fromSessionKey=<key> replyId=<id>]
 *
 *   <message>
 *
 * Embedded-runner sessions compose this only for incoming user-role messages at request time and store the plain
 * message with a structured `teamChat` record. CLI-provider sessions hand the
 * composed text to the CLI as the prompt itself, so their transcripts persist
 * the marker block verbatim with NO record attached -- rendered raw, it leaks
 * model-facing plumbing into the chat. Parse it back into a record so those
 * transcripts render the same team-chat card, and strip the block from display.
 */
// The outgoing and notice alternatives remain solely to read historical CLI transcripts.
const TEAM_CHAT_MODEL_TEXT_RE =
  /^\[Team chat(?:: you sent this to agent "([^"]+)"|: message from agent "([^"]+)", not the operator| notice)\]\r?\n\[thread=([^\s\]]+)([^\]]*)\]\s*/;

function parseTeamChatModelText(text: string): { text: string; record: UiTeamChatRecord } | null {
  const m = text.match(TEAM_CHAT_MODEL_TEXT_RE);
  if (!m) return null;
  const [, toAgent, fromAgent, threadId, metaRest] = m;
  const runId = metaRest.match(/\brun=(\S+)/)?.[1];
  const fromSessionKey = metaRest.match(/\bfromSessionKey=(\S+)/)?.[1] ?? "";
  const replyId = metaRest.match(/\breplyId=(\S+)/)?.[1];
  const replyToValue = metaRest.match(/\breplyTo=(\S+)/)?.[1];
  const replyTo = replyToValue
    ? replyToValue
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean)
    : undefined;
  return {
    text: text.slice(m[0].length),
    record: {
      threadId,
      replyId,
      replyTo,
      // The marker names only the OTHER end; TeamChatMessageCard fills the
      // blank side from the current chat's agent.
      fromAgentId: fromAgent ?? "",
      fromSessionKey,
      toAgentId: toAgent ?? "",
      deliveryMode: "next-turn",
      direction: toAgent ? "outgoing" : fromAgent ? "incoming" : "notice",
      runId,
    },
  };
}

/**
 * Canonical mapper: raw runtime history records (from `chat.history` or
 * `chat.history.page`, which share a shape) → `RawChatMessage[]`. Strips
 * clientId and site-context markers, preserves model/usage, toolResult
 * metadata, transcript seqs, compaction markers, and a stable messageId.
 * This is the ONE place runtime messages become app messages -- the seed
 * builders and useChatSync (poll + load-older) all go through it so they
 * can't diverge.
 */
/**
 * The wire marker for "this attempt did not finish".
 *
 * Mirrors `isFailedAssistantMessage` in
 * `runtime/src/agents/session-transcript-repair.ts`, which is the runtime-side
 * owner of the same judgement and the one that keeps these turns out of the
 * provider payload. The two must agree on which turns count as failed: if this
 * side is narrower, a partial the model never sees still reads as an answer
 * here. No new field was needed for it -- `stopReason` was already on the
 * stored message and survives both history readers and the sanitiser unchanged.
 */
function readFailedAttempt(stopReason: unknown): RawChatMessage["failedAttempt"] {
  return stopReason === "error" || stopReason === "aborted" ? { reason: stopReason } : undefined;
}

export function mapRawChatMessages(raw: Record<string, unknown>[]): RawChatMessage[] {
  const messages: RawChatMessage[] = [];
  // Seqs of hidden/skipped messages awaiting fold onto the next rendered entry,
  // so the load-older pagination floor reflects them (see RawChatMessage.coveredSeqs).
  let carrySeqs: number[] = [];
  let carryClientIds: string[] = [];
  let carryHiddenInputs: HiddenSyntheticInputKind[] = [];
  // The source the page's `chat-import` entry names, for an imported reply
  // written before replies named their own.
  let importSource: string | undefined;
  for (const msg of raw) {
    const ocMeta = (msg as Record<string, unknown>).__playerOne as
      | {
          seq?: number;
          id?: string;
          ts?: number;
          turnNo?: number;
          kind?: string;
          system?: unknown;
          provider?: string;
          modelId?: string;
          credentialType?: string;
          initiatedBy?: string;
          thinkingLevel?: string;
          usageLedger?: unknown;
          truncated?: boolean;
          reason?: string;
          bytes?: number;
          clientMessageId?: string;
          replyToMessage?: boolean;
          uiResponse?: unknown;
        }
      | undefined;
    const ocSeq = typeof ocMeta?.seq === "number" ? ocMeta.seq : undefined;
    const role = msg.role as string;
    if (role !== "user" && role !== "assistant" && role !== "system" && role !== "toolResult") {
      if (ocSeq != null) carrySeqs.push(ocSeq);
      continue;
    }
    // Skip persisted abort partials -- these duplicate text already in the
    // transcript from the Pi runner's own flush.  The runtime writes them as
    // a safety net with an `playerOneAbort` marker (an older build's partial
    // carries the old key).
    const rawMsg = msg as Record<string, unknown>;
    if (rawMsg.playerOneAbort || rawMsg[LEGACY_TRANSCRIPT_KEYS.abort]) {
      if (ocSeq != null) carrySeqs.push(ocSeq);
      continue;
    }
    const rawTs = (msg.timestamp ?? msg.createdAt ?? msg.created_at) as string | number | undefined;
    const createdAt = rawTs ? new Date(rawTs) : undefined;

    // Extract raw text for clientId extraction before stripping
    const rawContentStr =
      typeof msg.content === "string"
        ? msg.content
        : typeof msg.text === "string"
          ? (msg.text as string)
          : Array.isArray(msg.content)
            ? (msg.content as ChatContentBlock[])
                .filter((b) => b.type === "text")
                .map((b) => b.text ?? "")
                .join("\n")
            : "";
    const structuredClientId =
      typeof ocMeta?.clientMessageId === "string" && ocMeta.clientMessageId.trim()
        ? ocMeta.clientMessageId.trim()
        : typeof msg.clientMessageId === "string" && msg.clientMessageId.trim()
          ? msg.clientMessageId.trim()
          : undefined;
    const legacyClientIdMatch = rawContentStr.match(/<!-- clientId:([\w-]+) -->/);
    const clientId = structuredClientId ?? legacyClientIdMatch?.[1];
    // A peer's row is never one of this instance's own hidden inputs, whatever
    // its text begins with: another instance could otherwise write words into
    // the owner's chat that the owner never sees, and have them answered.
    const fromRemotePeer =
      ((msg as Record<string, unknown>).provenance as { kind?: unknown } | undefined)?.kind === "remote_peer";
    const hiddenInput = role === "user" && !fromRemotePeer
      ? classifyHiddenSyntheticInput(rawContentStr)
      : undefined;
    if (
      role === "user" &&
      rawContentStr &&
      hiddenInput
    ) {
      if (ocSeq != null) carrySeqs.push(ocSeq);
      if (clientId) carryClientIds.push(clientId);
      carryHiddenInputs.push(hiddenInput);
      continue;
    }

    const historyOmission = role !== "toolResult" &&
      ((ocMeta?.truncated === true && ocMeta.reason === "oversized") ||
        isChatHistoryOversizedPlaceholder(rawContentStr))
      ? {
          type: "chat-history-omission" as const,
          reason: "oversized" as const,
          originalRole: role as ChatHistoryOmission["originalRole"],
          ...(typeof ocMeta?.bytes === "number" &&
          Number.isFinite(ocMeta.bytes) &&
          ocMeta.bytes >= 0
            ? { bytes: ocMeta.bytes }
            : {}),
        }
      : undefined;

    // Strip markers from legacy transcripts and site-assist context comments
    // so neither reaches display.
    let content: string | ChatContentBlock[];
    if (Array.isArray(msg.content)) {
      content = (msg.content as ChatContentBlock[]).map((block) =>
        block.type === "text" && typeof block.text === "string"
          ? { ...block, text: stripHiddenMarkers(block.text) }
          : block,
      );
    } else if (typeof msg.content === "string") {
      content = stripHiddenMarkers(msg.content);
    } else if (typeof msg.text === "string") {
      content = stripHiddenMarkers(msg.text as string);
    } else {
      if (ocSeq != null) carrySeqs.push(ocSeq);
      continue;
    }

    const entry: RawChatMessage = {
      role: historyOmission ? "system" : (role as RawChatMessage["role"]),
      content,
      createdAt,
      ...(historyOmission ? { historyOmission } : {}),
    };
    if (role === "user" && (ocMeta?.replyToMessage === true || msg.replyToMessage === true)) {
      entry.replyToMessage = true;
    }

    // Preserve provider, model name, and usage for assistant messages.
    if (role === "assistant") {
      if (typeof msg.provider === "string" && msg.provider) {
        entry.provider = msg.provider;
      }
      if (typeof msg.model === "string" && msg.model) {
        entry.model = msg.model;
      }
      entry.usage = readReplyUsage(msg);
      entry.usageAccounting = readUsageLedger(ocMeta?.usageLedger);
      const failedAttempt = readFailedAttempt(msg.stopReason);
      if (failedAttempt) entry.failedAttempt = failedAttempt;
    }

    // Preserve Player One toolResult metadata for pairing
    if (role === "toolResult") {
      if (msg.toolCallId) entry.toolCallId = msg.toolCallId as string;
      if (msg.toolName) entry.toolName = msg.toolName as string;
      if (msg.isError) entry.isError = msg.isError as boolean;
      if (ocMeta?.truncated === true && ocMeta.reason === "oversized") {
        entry.toolResultOmission = {
          type: "tool-result-omission",
          reason: "oversized",
          ...(typeof ocMeta.bytes === "number" && Number.isFinite(ocMeta.bytes) && ocMeta.bytes >= 0
            ? { bytes: ocMeta.bytes }
            : {}),
        };
      }
    }

    // Preserve transcript sequence number for stable delete/rewind/fork addressing.
    if (ocSeq != null) {
      entry.transcriptSeqs = [ocSeq];
    }
    const entryLocator = readTranscriptEntryLocator(ocMeta);
    if (entryLocator) entry.entryLocators = [entryLocator];
    // Fold any hidden/skipped seqs that preceded this entry (e.g. the hidden
    // kickoff at seq 1) onto it, so load-older pagination sees the true oldest
    // transcript seq even though those messages are not rendered.
    if (carrySeqs.length > 0) {
      entry.coveredSeqs = carrySeqs;
      carrySeqs = [];
    }
    if (carryClientIds.length > 0) {
      entry.coveredClientIds = carryClientIds;
      carryClientIds = [];
    }
    if (carryHiddenInputs.length > 0) {
      entry.coveredHiddenInputs = carryHiddenInputs;
      carryHiddenInputs = [];
    }

    // Compaction boundary marker -- flag it so the converter routes it to the
    // divider renderer instead of showing the bare "Compaction" placeholder.
    if (ocMeta?.kind === "compaction") {
      entry.compaction = { id: typeof ocMeta.id === "string" ? ocMeta.id : undefined };
    }

    // Mid-conversation model switch -- rendered as a "Switched to <model>" divider.
    if (ocMeta?.kind === "model_change") {
      entry.modelChange = {
        provider: typeof ocMeta.provider === "string" ? ocMeta.provider : undefined,
        modelId: typeof ocMeta.modelId === "string" ? ocMeta.modelId : undefined,
        credentialType:
          typeof ocMeta.credentialType === "string" ? ocMeta.credentialType : undefined,
        initiatedBy: readModelInitiatedBy(ocMeta.initiatedBy),
        thinkingLevel: typeof ocMeta.thinkingLevel === "string" ? ocMeta.thinkingLevel : undefined,
      };
    }

    // Mid-conversation effort switch -- rendered as an "Effort <level>" divider.
    if (ocMeta?.kind === "thinking_level_change") {
      entry.thinkingChange = {
        level: typeof ocMeta.thinkingLevel === "string" ? ocMeta.thinkingLevel : undefined,
      };
    }

    // System entry (error / limit / restart / notice) -- carry the typed meta so
    // the converter routes it to the SystemNoticeCard instead of a user bubble.
    //
    // Source of truth is the typed `playerOneSystem` field on the stored message.
    // The runtime *core* reader lifts it onto `__playerOne.kind:"system"`, but the
    // paged history reader (chat.history.page / offset-index reconstruct) and the
    // live broadcasters only attach {id,seq} and never lift kind:"system" -- they
    // do preserve the raw `playerOneSystem` field, though. So prefer the surfaced
    // envelope, and fall back to the raw field, so a system notice lands in the
    // system slot on every wire path rather than rendering as a user bubble.
    if (ocMeta?.kind === "system") {
      const systemMeta = readSystemEntryMeta(ocMeta.system);
      if (systemMeta) entry.system = systemMeta;
    } else {
      const raw = msg as Record<string, unknown>;
      // A row an older build wrote carries the metadata under the old key.
      const systemMeta = readSystemEntryMeta(raw.playerOneSystem ?? raw[LEGACY_TRANSCRIPT_KEYS.system]);
      if (systemMeta) entry.system = systemMeta;
    }
    // A Stop's notice stored before the runtime put a marker on the row is its
    // bracketed text and nothing else. Transcripts still hold those rows, so
    // one is routed as the notice it is: the badge then shows the row's own
    // time, which a text part inside the reply above never had.
    if (!entry.system && role === "assistant" && isAbortNoticeText(rawContentStr)) {
      entry.system = { type: "abort", severity: "info" };
    }

    const teamChat = readTeamChatRecord((msg as Record<string, unknown>).teamChat);
    if (teamChat) entry.teamChat = teamChat;

    const remoteLiveVoice = readRemoteLiveVoice((msg as Record<string, unknown>).remoteLiveVoice);
    if (remoteLiveVoice) entry.remoteLiveVoice = remoteLiveVoice;

    if (entry.system?.type === CHAT_IMPORT_ENTRY_TYPE) {
      importSource = readImportSource(entry.system.data?.source) ?? importSource;
    }
    if (role === "assistant" && !entry.system) {
      const importedFrom =
        readImportedFrom((msg as Record<string, unknown>).importedFrom) ??
        (entry.provider === IMPORTED_REPLY_PROVIDER ? { ...(importSource ? { source: importSource } : {}) } : undefined);
      if (importedFrom) entry.importedFrom = importedFrom;
      const scheduledTask = readScheduledTaskPost((msg as Record<string, unknown>)[SCHEDULED_TASK_POST_FIELD]);
      if (scheduledTask) entry.scheduledTask = scheduledTask;
    }

    // CLI-provider transcripts persist the model-facing marker block as the
    // user message text (see parseTeamChatModelText) with no structured record
    // attached. Strip it from display always; synthesize the record only when
    // none is attached. The text may live in a bare string OR the first text
    // block of a content array (image/file turns), so handle both.
    if (role === "user") {
      if (typeof entry.content === "string") {
        const parsed = parseTeamChatModelText(entry.content);
        if (parsed) {
          entry.content = parsed.text;
          if (!entry.teamChat) entry.teamChat = parsed.record;
        }
      } else if (Array.isArray(entry.content)) {
        const firstText = entry.content.find(
          (b): b is ChatContentBlock & { text: string } =>
            b.type === "text" && typeof b.text === "string",
        );
        const parsed = firstText ? parseTeamChatModelText(firstText.text) : null;
        if (parsed && firstText) {
          firstText.text = parsed.text;
          if (!entry.teamChat) entry.teamChat = parsed.record;
        }
      }
    }

    // A telephone caller's turn: the runtime stamps `senderLabel` on the
    // stored message the way it does for any channel sender, so it survives
    // every wire path like `playerOneSystem` above.
    if (role === "user") {
      const caller = parseCallerSenderLabel((msg as Record<string, unknown>).senderLabel);
      if (caller) entry.caller = caller;
    }

    // Team chat (inter-session) provenance travels on the raw stored message
    // (like `playerOneSystem` above), so it survives every wire path -- core
    // reader, paged history, and live broadcast -- without runtime lifting.
    if (role === "user") {
      const prov = (msg as Record<string, unknown>).provenance as
        | Record<string, unknown>
        | undefined;
      if (prov && prov.kind === "inter_session") {
        entry.interSession = {
          sourceSessionKey:
            typeof prov.sourceSessionKey === "string" ? prov.sourceSessionKey : undefined,
          sourceChannel: typeof prov.sourceChannel === "string" ? prov.sourceChannel : undefined,
          sourceTool: typeof prov.sourceTool === "string" ? prov.sourceTool : undefined,
        };
      } else if (prov && prov.kind === "remote_peer") {
        // Same wire path as the two above: the stored provenance survives the
        // core reader, the paged history and the live broadcast without the
        // runtime lifting anything.
        entry.remotePeer = {
          author: readTeamChatRemoteAuthor(prov.remoteAuthor),
          sourceChannel: typeof prov.sourceChannel === "string" ? prov.sourceChannel : undefined,
          sourceTool: typeof prov.sourceTool === "string" ? prov.sourceTool : undefined,
        };
      } else {
        const localSource = readLocalSource(prov);
        if (localSource) entry.localSource = localSource;
      }
    }

    // Structured metadata is authoritative; the text parser keeps old
    // transcripts and cached clients compatible during rollout.
    if (clientId) {
      entry.clientId = clientId;
    }
    // The press stamp the doors write on a card's answer row
    // (`__playerOne.uiResponse`): the only thing that makes a row a card's
    // answer. A marker in a row's words is never read as one (UserMessage).
    const uiResponseStamp = role === "user" ? readUiResponseStamp(ocMeta?.uiResponse) : null;
    if (uiResponseStamp) {
      entry.uiResponse = uiResponseStamp;
    }

    // Stable message identity for merge-by-ID.
    // Prefer __playerOne.id, fall back to seq-based ID.
    if (typeof ocMeta?.id === "string") {
      entry.messageId = ocMeta.id;
    } else if (typeof ocMeta?.seq === "number") {
      entry.messageId = `seq:${ocMeta.seq}`;
    } else {
      // Messages without server identity get a positional fallback.
      // This is stable within a single fetch but not across fetches,
      // so these messages can still be replaced by a richer fetch.
      entry.messageId = `pos:${messages.length}`;
    }

    messages.push(entry);
  }
  // Trailing hidden/skipped messages with no following rendered entry: fold their
  // seqs onto the last entry so the pagination floor still reflects them.
  if (
    messages.length > 0 &&
    (carrySeqs.length > 0 || carryClientIds.length > 0 || carryHiddenInputs.length > 0)
  ) {
    const last = messages[messages.length - 1];
    if (carrySeqs.length > 0) {
      last.coveredSeqs = [...(last.coveredSeqs ?? []), ...carrySeqs];
    }
    if (carryClientIds.length > 0) {
      last.coveredClientIds = [...(last.coveredClientIds ?? []), ...carryClientIds];
    }
    if (carryHiddenInputs.length > 0) {
      last.coveredHiddenInputs = [
        ...(last.coveredHiddenInputs ?? []),
        ...carryHiddenInputs,
      ];
    }
  }
  return messages;
}

// ---------------------------------------------------------------------------
// assistant-ui ThreadMessageLike content parts
// ---------------------------------------------------------------------------

type TextPart = { readonly type: "text"; readonly text: string };
type ImagePart = {
  readonly type: "image";
  readonly image: string;
  readonly filename?: string;
  readonly mimeType?: string;
  readonly workspaceId?: string;
  readonly path?: string;
};
type FilePart = {
  readonly type: "file";
  readonly data: string;
  readonly filename?: string;
  readonly mimeType: string;
  readonly workspaceId?: string;
  readonly path?: string;
  readonly size?: number;
};
type AudioPart = {
  readonly type: "audio";
  readonly url: string;
  readonly filename?: string;
  readonly mimeType?: string;
  readonly workspaceId?: string;
  readonly path?: string;
  readonly size?: number;
  readonly origin?: "voice-recorder";
};
type ReasoningPart = { readonly type: "reasoning"; readonly text: string };
type ToolCallPart = {
  readonly type: "tool-call";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args?: Record<string, unknown>;
  readonly result?: unknown;
  readonly isError?: boolean;
};
/**
 * Set on the first part of each further API message merged into one card
 * (the runtime stores each model turn as its own row; the card shows a reply
 * as one). The renderer draws a light rule before the next visible content.
 */
type MessageStart = { readonly messageStart?: true };
type ContentPart = (TextPart | ImagePart | FilePart | AudioPart | ReasoningPart | ToolCallPart) &
  MessageStart;

type AudioSayPresentation = {
  readonly toolCallId: string;
  readonly audioTag: string;
  readonly spokenText?: string;
};

type MessageStatus =
  | { readonly type: "complete"; readonly reason: "stop" | "unknown" }
  | { readonly type: "running" }
  | { readonly type: "incomplete"; readonly reason: string };

export type ThreadMessageLike = {
  readonly role: "user" | "assistant" | "system";
  readonly content: string | readonly ContentPart[];
  readonly id?: string;
  readonly createdAt?: Date;
  readonly status?: MessageStatus;
  readonly metadata?: {
    readonly custom?: Record<string, unknown>;
  };
};

/** A visible system timeline marker rendered beside a stable user/assistant
 * row instead of occupying its own assistant-ui message slot. Keeping these
 * markers out of the runtime list prevents every later index-keyed row from
 * remounting when a model switch or system notice arrives mid-stream. */
export type UiSystemTimelineEntry = {
  readonly id: string;
  readonly content: ThreadMessageLike["content"];
  readonly createdAt?: Date;
  readonly custom?: Record<string, unknown>;
};

// ---------------------------------------------------------------------------
// Conversion
// ---------------------------------------------------------------------------

function resolveTimestamp(msg: RawChatMessage): Date | undefined {
  if (msg.createdAt) return msg.createdAt;
  const raw = msg.timestamp;
  if (!raw) return undefined;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** Extract plain text from a content array or string. */
function extractPlainText(content: string | ChatContentBlock[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text!)
    .join("\n");
}

/** Read either runtime spelling of a tool call's arguments. */
function readToolCallArgs(block: ChatContentBlock): Record<string, unknown> | undefined {
  if (block.input && typeof block.input === "object") {
    return block.input as Record<string, unknown>;
  }
  if (block.arguments && typeof block.arguments === "object") {
    return block.arguments as Record<string, unknown>;
  }
  if (typeof block.arguments !== "string") return undefined;

  try {
    return JSON.parse(block.arguments) as Record<string, unknown>;
  } catch {
    return { raw: block.arguments };
  }
}

const COMPLETE_AUDIO_ELEMENT_RE = /<audio\b[^>]*>[\s\S]*?<\/audio\s*>/gi;
const AUDIO_OPEN_TAG_RE = /<audio\b[^>]*\/?>/gi;
const AUDIO_SAY_RESULT_ATTRIBUTE_RE = /\sdata-audio-say-result(?:\s*=|(?=[\s/>]))/i;
const GENERATED_AUDIO_ATTRIBUTE_RE = /\sdata-(?:autoplay|compact|caption)(?:\s*=|(?=[\s/>]))/i;
const WORKSPACE_AUDIO_SOURCE_RE =
  /\ssrc\s*=\s*(?:"workspace:\/\/[^"\s]*\/audio\/|'workspace:\/\/[^'\s]*\/audio\/|workspace:\/\/[^\s>]*\/audio\/)/i;

function tidyRemovedAudioMarkup(text: string): string {
  return text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isUnverifiedGeneratedAudio(element: string): boolean {
  const openingTag = element.slice(0, element.indexOf(">") + 1);
  if (AUDIO_SAY_RESULT_ATTRIBUTE_RE.test(openingTag)) return false;
  return (
    GENERATED_AUDIO_ATTRIBUTE_RE.test(openingTag) || WORKSPACE_AUDIO_SOURCE_RE.test(openingTag)
  );
}

/**
 * Model-authored audio markup is not authoritative for audio_say. During a
 * streamed turn the text can finish a guessed tag before the following tool
 * call block arrives. Remove generated-looking tags even in that brief phase,
 * so they cannot request a missing file or consume the autoplay target.
 */
function stripUnverifiedGeneratedAudioElements(text: string): string {
  let removed = false;
  const withoutCompleteElements = text.replace(COMPLETE_AUDIO_ELEMENT_RE, (element) => {
    if (!isUnverifiedGeneratedAudio(element)) return element;
    removed = true;
    return "";
  });
  const withoutStandaloneOpenTags = withoutCompleteElements.replace(AUDIO_OPEN_TAG_RE, (tag) => {
    if (!isUnverifiedGeneratedAudio(tag)) return tag;
    removed = true;
    return "";
  });
  return removed ? tidyRemovedAudioMarkup(withoutStandaloneOpenTags) : text;
}

/** Remove every model-authored audio element once its audio_say call is known. */
function stripCompleteAudioElements(text: string): string {
  return tidyRemovedAudioMarkup(
    text.replace(COMPLETE_AUDIO_ELEMENT_RE, "").replace(AUDIO_OPEN_TAG_RE, ""),
  );
}

function markAudioSayResultTag(audioTag: string): string | null {
  if (!/<audio\b/i.test(audioTag)) return null;
  if (AUDIO_SAY_RESULT_ATTRIBUTE_RE.test(audioTag)) return audioTag;
  return audioTag.replace(/<audio\b/i, '<audio data-audio-say-result="1"');
}

function collectAudioSayPresentations(blocks: ChatContentBlock[]): {
  hasAudioSayCall: boolean;
  presentations: AudioSayPresentation[];
} {
  const callOrder: string[] = [];
  const spokenTextByCall = new Map<string, string>();

  for (const block of blocks) {
    if (
      (block.type !== "tool_use" && block.type !== "toolCall") ||
      block.name !== "audio_say" ||
      typeof block.id !== "string"
    ) {
      continue;
    }
    if (!spokenTextByCall.has(block.id)) callOrder.push(block.id);
    const text = readToolCallArgs(block)?.text;
    spokenTextByCall.set(block.id, typeof text === "string" ? text.trim() : "");
  }

  if (callOrder.length === 0) {
    return { hasAudioSayCall: false, presentations: [] };
  }

  const presentationByCall = new Map<string, AudioSayPresentation>();
  for (const block of blocks) {
    if (
      block.type !== "tool_result" ||
      block.is_error === true ||
      typeof block.tool_use_id !== "string" ||
      !spokenTextByCall.has(block.tool_use_id)
    ) {
      continue;
    }

    const resultText = toolResultText(block.content);
    if (!resultText) continue;
    try {
      const parsed = JSON.parse(resultText) as Record<string, unknown>;
      if (typeof parsed.error === "string" || typeof parsed.audioTag !== "string") continue;
      const markedAudioTag = markAudioSayResultTag(parsed.audioTag);
      if (!markedAudioTag) continue;
      presentationByCall.set(block.tool_use_id, {
        toolCallId: block.tool_use_id,
        audioTag: markedAudioTag,
        spokenText: spokenTextByCall.get(block.tool_use_id) || undefined,
      });
    } catch {
      // The tool card still shows malformed results. They must not create media.
    }
  }

  return {
    hasAudioSayCall: true,
    presentations: callOrder.flatMap((callId) => {
      const presentation = presentationByCall.get(callId);
      return presentation ? [presentation] : [];
    }),
  };
}

/**
 * Clean a user turn for display. Server/UI envelopes can wrap the message and
 * must not show in the bubble:
 *   1. the legacy UI `<!-- clientId:UUID -->` dedup marker
 *   2. the trailing `<!-- [Sun 2026-05-24 00:42 GMT+2] -->` timestamp comment.
 *      The runtime no longer injects this (timestamp injection was removed
 *      2026-06-16), but turns persisted while it was live still carry it — and
 *      if it survives to a card parser it breaks anchored widget matchers, so
 *      strip it here. Tail allows trailing whitespace/newlines so a comment on
 *      its own final line is still removed.
 *   3. a legacy leading `[Sun 2026-05-24 00:42 GMT+2]` timestamp — only when a
 *      `/`-command follows it, so normal prose starting with a bracket is left
 *      alone. So an old `[Sun ... GMT+2] /compact\n<!-- clientId:... -->` renders as
 *      `/compact`. (Older leading-prefix form; kept for turns persisted then.)
 */
function cleanUserDisplayText(text: string): string {
  return (
    text
      .replace(/\n?<!-- clientId:[\w-]+ -->/g, "")
      .replace(/[ \t]*<!-- \[[A-Za-z]{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]]*\] -->[ \t\r\n]*$/, "")
      // Older leading injected-timestamp form `[Fri 2026-06-12 14:56 GMT+2] `,
      // stripped unconditionally. The 3-letter-day + ISO-date + HH:MM skeleton is
      // injection-specific (channel envelopes like `[Discord …]` and plain
      // `[note]` never match it), so this can't eat real prose.
      .replace(/^[ \t]*\[[A-Za-z]{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]]*\][ \t]*/, "")
      .replace(/^[ \t]*\[[^\]\n]*\][ \t]*(?=\/\S)/, "")
  );
}

/**
 * The cards a manifest reserves before its URLs are signed: audio and plain
 * files, never images (a picture has no card to hold its place). One answer for
 * a row stored as a string and a row stored as blocks.
 */
function reservedAttachmentParts(
  attachments: ReturnType<typeof extractAttachmentManifest>["attachments"],
): ContentPart[] {
  const parts: ContentPart[] = [];
  for (const ref of attachments) {
    if (ref.mimeType.startsWith("image/")) continue;
    if (ref.mimeType.startsWith("audio/")) {
      parts.push({
        type: "audio",
        url: "",
        filename: ref.fileName,
        mimeType: ref.mimeType,
        workspaceId: ref.workspaceId,
        path: ref.path,
        size: ref.size,
        origin: ref.origin,
      });
      continue;
    }
    parts.push({
      type: "file",
      data: "",
      filename: ref.fileName,
      mimeType: ref.mimeType || "application/octet-stream",
      workspaceId: ref.workspaceId,
      path: ref.path,
      size: ref.size,
    });
  }
  return parts;
}

/** Convert user message content blocks, preserving text, image, audio, and file parts. */
function convertUserContentBlocks(blocks: ChatContentBlock[]): ContentPart[] {
  const parts: ContentPart[] = [];
  // A row stored as blocks carries its manifest inside a text block: a channel
  // message (its files, `media/inbound/`) or any row painted before the async
  // attachment pass. The manifest is markup, never words, so it is lifted out
  // here exactly as for a row stored as a string, and its cards reserved.
  const manifestRefs: ReturnType<typeof extractAttachmentManifest>["attachments"] = [];
  for (const block of blocks) {
    if (block.type === "text" && block.text) {
      // Hide the "[Audio message]" placeholder text when audio blocks are present
      if (block.text === "[Audio message]" && blocks.some((b) => b.type === "audio")) {
        continue;
      }
      const { text, attachments } = extractAttachmentManifest(block.text);
      manifestRefs.push(...attachments);
      const displayText = cleanUserDisplayText(text);
      if (attachments.length > 0 && !displayText.trim()) continue;
      parts.push({ type: "text", text: displayText });
    } else if (block.type === "image") {
      const dataUrl = extractImageDataUrl(block);
      if (dataUrl) {
        parts.push({
          type: "image",
          image: dataUrl,
          filename: typeof block.fileName === "string" ? block.fileName : undefined,
          mimeType: typeof block.mimeType === "string" ? block.mimeType : undefined,
          workspaceId: typeof block.workspaceId === "string" ? block.workspaceId : undefined,
          path: typeof block.path === "string" ? block.path : undefined,
        });
      }
      // Omitted/sanitised images (no data) are silently dropped -- the user
      // already saw the image in the original session; showing "[Image]"
      // placeholder adds noise without value.
    } else if (block.type === "audio") {
      const url = extractAudioUrl(block);
      // A recording still uploading has no URL yet, so keep its part and let
      // the player render in a pending state. Dropping it is what left the
      // bubble empty until the upload finished and a player popped in.
      // Recorder origin only: a server audio block with no URL really is
      // unavailable, and silently dropping that stays correct.
      const pendingRecording = !url && block.origin === "voice-recorder";
      if (url || pendingRecording) {
        parts.push({
          type: "audio",
          url: url ?? "",
          filename: typeof block.fileName === "string" ? block.fileName : undefined,
          mimeType: typeof block.mimeType === "string" ? block.mimeType : undefined,
          workspaceId: typeof block.workspaceId === "string" ? block.workspaceId : undefined,
          path: typeof block.path === "string" ? block.path : undefined,
          size: typeof block.size === "number" ? block.size : undefined,
          origin: block.origin === "voice-recorder" ? "voice-recorder" : undefined,
        });
      }
    } else if (block.type === "file") {
      const url = extractFileUrl(block);
      const mimeType =
        typeof block.mimeType === "string" && block.mimeType.length > 0
          ? block.mimeType
          : "application/octet-stream";
      if (url) {
        parts.push({
          type: "file",
          data: url,
          filename: typeof block.fileName === "string" ? block.fileName : undefined,
          mimeType,
          workspaceId: typeof block.workspaceId === "string" ? block.workspaceId : undefined,
          path: typeof block.path === "string" ? block.path : undefined,
          size: typeof block.size === "number" ? block.size : undefined,
        });
      }
    }
  }
  parts.push(...reservedAttachmentParts(manifestRefs));
  return parts;
}

/**
 * Extract a playable URL from an audio content block.
 * Supports URL source (from workspace persistence).
 */
function extractAudioUrl(block: ChatContentBlock): string | undefined {
  const source = block.source as { type?: string; url?: string } | undefined;
  if (source?.type === "url" && typeof source.url === "string" && source.url.length > 0) {
    return source.url;
  }
  // Direct url property
  if (typeof (block as Record<string, unknown>).url === "string") {
    return (block as Record<string, unknown>).url as string;
  }
  return undefined;
}

function extractFileUrl(block: ChatContentBlock): string | undefined {
  const source = block.source as { type?: string; url?: string } | undefined;
  if (source?.type === "url" && typeof source.url === "string" && source.url.length > 0) {
    return source.url;
  }
  if (typeof (block as Record<string, unknown>).url === "string") {
    return (block as Record<string, unknown>).url as string;
  }
  return undefined;
}

/**
 * Try to extract an image URL from an image content block.
 * Handles four formats:
 *   1. Anthropic nested base64: { source: { type: "base64", media_type, data } }
 *   2. Player One flat:           { data: "base64...", mimeType: "image/jpeg" }
 *   3. URL source (workspace):  { source: { type: "url", url: "https://..." } }
 *   4. Sanitised:               { omitted: true } -- returns undefined
 */
function extractImageDataUrl(block: ChatContentBlock): string | undefined {
  const source = block.source as
    | { type?: string; media_type?: string; data?: string; url?: string }
    | undefined;
  // Format 1: Anthropic nested base64
  if (source?.type === "base64" && source.data) {
    return `data:${source.media_type ?? "image/jpeg"};base64,${source.data}`;
  }
  // Format 3: URL source (from workspace persistence)
  if (source?.type === "url" && typeof source.url === "string" && source.url.length > 0) {
    return source.url;
  }
  // Format 2: Player One flat (data + mimeType at top level)
  const data = (block as Record<string, unknown>).data as string | undefined;
  const mimeType = (block as Record<string, unknown>).mimeType as string | undefined;
  if (typeof data === "string" && data.length > 0) {
    return `data:${mimeType ?? "image/jpeg"};base64,${data}`;
  }
  // Format 4: sanitised / omitted -- no image data available
  return undefined;
}

/** Convert a single runtime content block array to assistant-ui parts. */
function convertContentBlocks(blocks: ChatContentBlock[]): ContentPart[] {
  const parts: ContentPart[] = [];
  // Collect tool-call parts by ID so we can attach results
  const toolCallMap = new Map<string, ToolCallPart>();
  const audioSay = collectAudioSayPresentations(blocks);
  // A block that starts a further message passes that on to the first part
  // it produced; a tool call's map entry follows the copy so its result
  // still attaches.
  const markStart = (index: number) => {
    const part = parts[index];
    if (!part || part.messageStart) return;
    const marked: ContentPart = { ...part, messageStart: true };
    parts[index] = marked;
    if (marked.type === "tool-call") toolCallMap.set(marked.toolCallId, marked);
  };

  for (const block of blocks) {
    const before = parts.length;
    switch (block.type) {
      case "text": {
        const rawText = block.text ?? "";
        const verifiedText = stripUnverifiedGeneratedAudioElements(rawText);
        const displayText = audioSay.hasAudioSayCall
          ? stripCompleteAudioElements(verifiedText)
          : verifiedText;
        const parsed = parseAssistantTaggedText(displayText);
        for (const r of parsed.reasoning) {
          parts.push({ type: "reasoning", text: r });
        }
        if (parsed.text) parts.push({ type: "text", text: parsed.text });
        break;
      }

      case "thinking": {
        const text = block.thinking ?? "";
        if (text) parts.push({ type: "reasoning", text });
        break;
      }

      case "tool_use":
      case "toolCall": {
        const toolCallId = block.id ?? `tool-${parts.length}`;
        // Skip duplicate tool_use blocks (can happen when streaming overlay
        // merges into server history that already contains the same call).
        if (toolCallMap.has(toolCallId)) break;
        const { toolName, args } = unwrapToolsLoadCall(block.name ?? "unknown", readToolCallArgs(block));
        const part: ToolCallPart = { type: "tool-call", toolCallId, toolName, args };
        parts.push(part);
        toolCallMap.set(toolCallId, part);
        break;
      }

      case "tool_result": {
        const useId = block.tool_use_id;
        if (!useId) break;
        const matchingCall = toolCallMap.get(useId);
        if (!matchingCall) break;
        // Mutate the tool-call part to attach the result.
        // Text only, on purpose. An image inside a tool result (a Sidekick
        // screenshot, a camera snap) is the MODEL'S copy: a base64 block the
        // runtime adds for a vision model. The chat never renders it. The same
        // picture is saved as a workspace file and reaches the card through the
        // row's attachment manifest as a signed URL (rebuildManifestRowContent),
        // which keeps megabytes of base64 out of the DOM and out of the
        // converter's fingerprints.
        const resultText =
          typeof block.content === "string"
            ? block.content
            : Array.isArray(block.content)
              ? block.content
                  .filter((b) => b.type === "text" && typeof b.text === "string")
                  .map((b) => b.text!)
                  .join("\n")
              : undefined;
        const resultOmission = isToolResultOmission(block.resultOmission)
          ? block.resultOmission
          : undefined;
        // Replace the part in-place via the map reference
        const idx = parts.indexOf(matchingCall);
        if (idx >= 0) {
          parts[idx] = {
            ...matchingCall,
            result: resultOmission ?? resultText,
            isError: block.is_error ?? false,
          };
        }
        break;
      }

      case "image": {
        // Native image output from multimodal models.
        // Handles the same formats as user image blocks.
        const imageUrl = extractImageDataUrl(block);
        // Also handle OpenAI chat completions format: { type: "image", image_url: { url } }
        const openaiUrl = !imageUrl
          ? ((block as Record<string, unknown>).image_url as { url?: string } | undefined)?.url
          : undefined;
        const resolvedUrl = imageUrl ?? openaiUrl;
        if (resolvedUrl) {
          const filename = typeof block.fileName === "string" ? block.fileName : undefined;
          const mimeType =
            typeof block.mimeType === "string" && block.mimeType.length > 0
              ? block.mimeType
              : "image/jpeg";
          const workspaceId = typeof block.workspaceId === "string" ? block.workspaceId : undefined;
          const path = typeof block.path === "string" ? block.path : undefined;

          if (resolvedUrl.startsWith("data:")) {
            parts.push({
              type: "image",
              image: resolvedUrl,
              filename,
              mimeType,
              workspaceId,
              path,
            });
          } else {
            // assistant-ui rejects non-data assistant image parts. Represent
            // persisted workspace images as file parts and let the thread
            // renderer promote image/* files back to thumbnails.
            parts.push({
              type: "file",
              data: resolvedUrl,
              filename,
              mimeType,
              workspaceId,
              path,
            });
          }
        }
        break;
      }

      // Skip unknown block types (document, etc.) -- don't break rendering
      default:
        break;
    }
    if (block.messageStart === true && parts.length > before) markStart(before);
  }

  // Each successful audio_say shows its player, then the words it spoke in
  // the voice quote (#78). A reply that repeats them keeps its quote in place.
  for (const presentation of audioSay.presentations) {
    const spokenText = presentation.spokenText?.trim();
    const presentationParts: TextPart[] = [{ type: "text", text: presentation.audioTag }];
    if (spokenText && !quoteRepeatedSpokenText(parts, spokenText)) {
      presentationParts.push({ type: "text", text: wrapSayBlock(spokenText) });
    }
    const toolCallIndex = parts.findIndex(
      (part) => part.type === "tool-call" && part.toolCallId === presentation.toolCallId,
    );
    parts.splice(toolCallIndex >= 0 ? toolCallIndex + 1 : parts.length, 0, ...presentationParts);
  }

  return parts;
}

/** Turn the first text part whose paragraphs repeat `spoken` into its quote. */
function quoteRepeatedSpokenText(parts: ContentPart[], spoken: string): boolean {
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.type !== "text") continue;
    const quoted = quoteSpokenParagraphs(part.text, spoken);
    if (quoted === null) continue;
    parts[i] = { ...part, text: quoted };
    return true;
  }
  return false;
}

/** Compute a stable message id. A live team-chat preview and its later durable
 *  row have different storage ids, so use the exchange correlation first to
 *  prevent the card remounting as it settles. Other persisted messages prefer
 *  gateway-assigned transcript seqs, preserved across window slides. */
function stableMessageId(msg: RawChatMessage, index: number): string {
  const teamChat = msg.teamChat;
  if (teamChat?.runId) {
    const parts = [
      teamChat.threadId,
      teamChat.runId,
      teamChat.direction,
      teamChat.fromSessionKey,
      teamChat.toSessionKey ?? "",
    ];
    return `msg-team-${parts.map(encodeURIComponent).join(":")}`;
  }
  // A compaction episode is keyed by its operation id: the row the live record
  // stands in with and the durable row that replaces it are one React node, so
  // the card's light does not restart and its row does not fade out and in again
  // at the hand-over (see compaction-episode.ts).
  if (msg.compactionEpisode?.operationId) {
    return `msg-compaction-${encodeURIComponent(msg.compactionEpisode.operationId)}`;
  }
  // Same problem, same answer, for an ordinary send. The optimistic bubble and
  // its durable transcript row are different storage objects with different
  // ids, so correlate on the client id both of them carry. Keying the preview
  // on `client:<uuid>` and the durable row on its seq made assistant-ui unmount
  // one card and mount another as the send settled, replaying the entrance
  // animations -- the operator avatar popped on send and again about a second
  // later when the transcript row arrived. Server-originated rows have no
  // clientId and still fall through to the seq below.
  // The runtime also stamps that client id on the system entries it writes for
  // the same turn (the Sidekick lines). Those are not the operator's message:
  // keyed on the client id they took `msg-client-<uuid>` ahead of the durable
  // echo, which then fell back to a `~<entry id>` suffix and remounted anyway,
  // and two of them folded onto one row shared a React key. They key on their
  // seq like any other durable row (#837).
  if (msg.clientId && !msg.system) return `msg-client-${encodeURIComponent(msg.clientId)}`;
  const seqs = msg.transcriptSeqs;
  // One visible assistant card can absorb later transcript rows as tool
  // results and continuation turns arrive. Its identity must belong to the
  // first row in that visual group: keying on the whole sequence list changes
  // the id on every append, which makes assistant-ui unmount and rebuild the
  // card (replaying its avatar/message entrance animations). The complete
  // sequence list still lives in metadata for delete/rewind/fork addressing
  // and in the fingerprint below, so an expanded or edited group updates in
  // place without losing any transcript information.
  if (seqs && seqs.length > 0) return `msg-seq-${seqs[0]}`;
  // Optimistic client sends have no transcript seq yet but do carry a stable,
  // unique messageId (`client:<uuid>`).
  // Key on it so the message keeps a chat-independent identity instead of a
  // positional `msg-<index>`. A positional id is reused by assistant-ui across
  // chat switches, which leaked the previous chat's last-message createdAt onto a
  // freshly typed first message (it rendered the wrong "Nm ago"). Persisted
  // messages still use their seq id above, so this only affects pre-persist ones.
  if (msg.messageId) return `msg-id-${msg.messageId}`;
  return `msg-${index}`;
}

/** Convert a single raw runtime message to a ThreadMessageLike. */
type RawSystemTimelineEntry = {
  message: RawChatMessage;
  sourceIndex: number;
};

function addTranscriptMetadata(
  custom: Record<string, unknown>,
  message: RawChatMessage,
): void {
  if (message.transcriptSeqs?.length) custom.transcriptSeqs = message.transcriptSeqs;
  if (message.entryLocators?.length) custom.entryLocators = message.entryLocators;
  if (message.compactionEpisode) custom.compactionEpisode = message.compactionEpisode;
}

function convertSystemTimeline(
  entries: readonly RawSystemTimelineEntry[],
): UiSystemTimelineEntry[] | undefined {
  if (entries.length === 0) return undefined;
  return entries.flatMap(({ message, sourceIndex }): UiSystemTimelineEntry[] => {
    const converted = convertMessage(message, sourceIndex);
    if (converted?.role !== "system" || !converted.id) return [];
    return [
      {
        id: converted.id,
        content: converted.content,
        createdAt: converted.createdAt,
        custom: converted.metadata?.custom,
      },
    ];
  });
}

function convertMessage(
  msg: RawChatMessage,
  index: number,
  timelineAfter: readonly RawSystemTimelineEntry[] = [],
  timelineBefore: readonly RawSystemTimelineEntry[] = [],
): ThreadMessageLike | null {
  const role = msg.role;
  if (role !== "user" && role !== "assistant" && role !== "system") return null;

  const createdAt = resolveTimestamp(msg);
  const id = stableMessageId(msg, index);

  if (msg.historyOmission) {
    const custom: Record<string, unknown> = { historyOmission: msg.historyOmission };
    addTranscriptMetadata(custom, msg);
    return { role: "system", content: "", id, createdAt, metadata: { custom } };
  }

  // System entry (error / limit / restart / notice): the runtime stores it as a
  // user-role message tagged with structured meta. Route it to the system-notice
  // card regardless of the stored role, so it never renders as a user bubble.
  if (msg.system) {
    const raw = typeof msg.content === "string" ? msg.content : extractPlainText(msg.content);
    const text = raw.replace(/^\[system\]\s*/i, "");
    const custom: Record<string, unknown> = { system: msg.system };
    addTranscriptMetadata(custom, msg);
    return { role: "system", content: text, id, createdAt, metadata: { custom } };
  }

  // Compaction boundary marker: a system message tagged by the runtime.
  // Rendered as a divider by SystemMessage, not as text -- carry the entry id
  // through metadata so the divider can lazily fetch the summary.
  if (role === "system" && msg.compaction) {
    const custom: Record<string, unknown> = { compaction: msg.compaction };
    addTranscriptMetadata(custom, msg);
    return { role, content: "", id, createdAt, metadata: { custom } };
  }

  // Mid-conversation model switch: rendered as a "Switched to <model>" divider.
  if (role === "system" && msg.modelChange) {
    const custom: Record<string, unknown> = { modelChange: msg.modelChange };
    addTranscriptMetadata(custom, msg);
    return { role, content: "", id, createdAt, metadata: { custom } };
  }

  // Mid-conversation effort switch: rendered as an "Effort <level>" divider.
  if (role === "system" && msg.thinkingChange) {
    const custom: Record<string, unknown> = { thinkingChange: msg.thinkingChange };
    addTranscriptMetadata(custom, msg);
    return { role, content: "", id, createdAt, metadata: { custom } };
  }

  // System messages: keep as plain text
  if (role === "system") {
    const text = typeof msg.content === "string" ? msg.content : extractPlainText(msg.content);
    if (!text) return null;
    const custom: Record<string, unknown> = {};
    addTranscriptMetadata(custom, msg);
    const metadata = Object.keys(custom).length > 0 ? { custom } : undefined;
    return { role, content: text, id, createdAt, metadata };
  }

  const convertedTimeline = convertSystemTimeline(timelineAfter);

  // User messages: preserve text and image parts
  if (role === "user") {
    const userCustom: Record<string, unknown> = {};
    addTranscriptMetadata(userCustom, msg);
    if (msg.interSession) userCustom.interSession = msg.interSession;
    if (msg.caller) userCustom.caller = msg.caller;
    if (msg.teamChat) userCustom.teamChat = msg.teamChat;
    if (msg.remotePeer) userCustom.remotePeer = msg.remotePeer;
    if (msg.localSource) userCustom.localSource = msg.localSource;
    if (msg.replyToMessage) userCustom.replyToMessage = true;
    if (msg.voiceTranscriptionPending) userCustom.voiceTranscriptionPending = true;
    if (msg.uiResponse) userCustom.uiResponse = msg.uiResponse;
    const convertedTimelineBefore = convertSystemTimeline(timelineBefore);
    if (convertedTimelineBefore?.length) userCustom.timelineBefore = convertedTimelineBefore;
    if (convertedTimeline?.length) userCustom.timelineAfter = convertedTimeline;
    const metadata = Object.keys(userCustom).length > 0 ? { custom: userCustom } : undefined;
    if (typeof msg.content === "string") {
      if (!msg.content) return null;
      // Strip the <chat-attachments> manifest and reserve file/audio cards on
      // the first paint. The async attachment pass supplies signed URLs later,
      // while these stable placeholders prevent the controls from popping in.
      const { text: strippedText, attachments } = extractAttachmentManifest(msg.content);
      const displayText = cleanUserDisplayText(strippedText);
      const reserved = reservedAttachmentParts(attachments);
      if (reserved.length > 0) {
        const parts: ContentPart[] = [];
        if (displayText.trim()) parts.push({ type: "text", text: displayText });
        parts.push(...reserved);
        return { role, content: parts, id, createdAt, metadata };
      }
      if (!displayText) return null;
      return { role, content: displayText, id, createdAt, metadata };
    }
    const parts = convertUserContentBlocks(msg.content);
    if (parts.length === 0) return null;
    // If only text parts, collapse to a single string for simpler rendering
    if (parts.every((p) => p.type === "text")) {
      const text = parts.map((p) => (p as TextPart).text).join("\n");
      return { role, content: text, id, createdAt, metadata };
    }
    return { role, content: parts, id, createdAt, metadata };
  }

  // Assistant messages: convert content blocks if available.
  // Do NOT set an explicit status -- assistant-ui's auto-status system
  // assigns "running" to the last message when isRunning is true, which
  // drives the typing indicator.  An explicit status bypasses auto-status.
  const custom: Record<string, unknown> = {};
  if (msg.provider) custom.provider = msg.provider;
  if (msg.model) custom.model = msg.model;
  if (msg.usage) custom.usage = msg.usage;
  if (msg.usageAccounting) custom.usageAccounting = msg.usageAccounting;
  if (msg.failedAttempt) custom.failedAttempt = msg.failedAttempt;
  if (msg.liveTail) custom.liveTail = true;
  if (msg.teamChat) custom.teamChat = msg.teamChat;
  if (msg.remoteLiveVoice) custom.remoteLiveVoice = msg.remoteLiveVoice;
  if (msg.importedFrom) custom.importedFrom = msg.importedFrom;
  if (msg.scheduledTask) custom.scheduledTask = msg.scheduledTask;
  addTranscriptMetadata(custom, msg);
  if (convertedTimeline?.length) custom.timelineAfter = convertedTimeline;
  const metadata = Object.keys(custom).length > 0 ? { custom } : undefined;

  if (typeof msg.content === "string") {
    if (!msg.content) return null;
    // Parse tag-based reasoning (Google/Gemini <think>/<final> format)
    const parsed = parseAssistantTaggedText(stripUnverifiedGeneratedAudioElements(msg.content));
    const parts: ContentPart[] = [];
    for (const r of parsed.reasoning) {
      parts.push({ type: "reasoning", text: r });
    }
    if (parsed.text) {
      parts.push({ type: "text", text: parsed.text });
    }
    if (parts.length === 0) return null;
    return {
      role: "assistant",
      content: parts,
      id,
      createdAt,
      metadata,
    };
  }

  if (Array.isArray(msg.content)) {
    const parts = convertContentBlocks(msg.content);
    if (parts.length === 0) return null; // Skip empty assistant messages
    return {
      role: "assistant",
      content: parts,
      id,
      createdAt,
      metadata,
    };
  }

  return null;
}

/**
 * Convert an array of raw runtime messages into ThreadMessageLike objects.
 * Filters out empty/invalid messages. Tool-result blocks are merged into
 * their matching tool-call parts.
 *
 * Consecutive assistant messages (which represent multiple API turns within
 * a single run) are merged into a single ThreadMessageLike so that all tool
 * calls and text appear in one cohesive message with a single ActivityGroup.
 *
 * Note: tool_result messages (role=user with only tool_result content) are
 * consumed by the preceding assistant message's tool-call parts and are NOT
 * emitted as separate user messages.
 */
/**
 * Identity-preserving cache for `convertToThreadMessages`.
 *
 * The streaming pipeline calls this on every chunk. Without a cache, every
 * message gets a fresh `ThreadMessageLike` object on every call (convertMessage
 * spreads), so the assistant-ui runtime treats every message as "changed" and
 * cascades a full thread re-render -- including ReactMarkdown re-runs on
 * settled assistant messages with audio/images.
 *
 * Strategy: per **stable message id** (derived from transcriptSeqs, falling
 * back to position), compute a cheap content fingerprint (role, model,
 * content shape + lengths). If the id has the same fingerprint as last call,
 * return the previously-converted reference verbatim. Only messages whose
 * fingerprint changed (in practice, just the currently-streaming one) get
 * re-converted.
 *
 * Keying by id (not position) means window slides -- a new message arriving
 * at the end pushes oldest off the front -- don't invalidate the cache. Each
 * message keeps the same React identity as its array position shifts, so
 * assistant-ui sees no churn and no full-thread re-render.
 */
const convertedCache = new Map<string, { fingerprint: string; converted: ThreadMessageLike }>();
const CACHE_GC_THRESHOLD = 500;

/** Last returned array, kept so we can return the same reference when no
 *  message actually changed. assistant-ui's runtime checks the messages prop
 *  by reference -- a new array on every call (even with identical entries)
 *  triggers a list rebuild that unmounts and remounts every message subtree,
 *  visible as every audio bubble reloading on every parent re-render. */
let prevOutput: ThreadMessageLike[] = [];

function timelineFingerprint(entries: readonly RawSystemTimelineEntry[]): string {
  return entries
    .map(({ message, sourceIndex }) => `${stableMessageId(message, sourceIndex)}=${fingerprint(message)}`)
    .join(";");
}

function fingerprint(
  msg: RawChatMessage,
  timelineAfter: readonly RawSystemTimelineEntry[] = [],
  timelineBefore: readonly RawSystemTimelineEntry[] = [],
): string {
  const role = msg.role;
  // Row identity participates so a cache entry can never be served for a
  // DIFFERENT row that happens to occupy the same id slot (seq-less rows
  // otherwise fingerprint down to little more than their content length).
  const mid = msg.messageId ?? "";
  const ts = msg.transcriptSeqs?.join(",") ?? "";
  const locators = (msg.entryLocators ?? [])
    .map((locator) => `${locator.entryId},${locator.entryTs ?? ""},${locator.turnNo ?? ""}`)
    .join(";");
  // Team-chat flag participates so a message first seen without provenance
  // (rare wire races) re-converts once the flagged fetch lands.
  const team = msg.teamChat
    ? `team:${msg.teamChat.threadId}:${msg.teamChat.direction}:${msg.teamChat.runId ?? ""}:`
    : msg.interSession
      ? "team:legacy:"
      : msg.remotePeer
        ? // Keyed on the author so a row that arrives before its attribution
          // does re-converts when the richer one lands, rather than keeping the
          // first render's generic name.
          `team:remote:${msg.remotePeer.author?.peerId ?? ""}:${msg.remotePeer.author?.displayName ?? ""}:`
        : localSourceKey(msg.localSource);
  const reply = msg.replyToMessage ? "reply:" : "";
  // The live-tail flag participates so the card re-converts the moment the
  // durable rows take over from the overlay.
  const live = msg.liveTail ? "live:" : "";
  // A caller turn first seen without its label re-converts once the stamped row lands.
  const caller = msg.caller ? `caller:${msg.caller.number ?? ""}:` : "";
  const provider = msg.provider ?? "";
  const model = msg.model ?? "";
  // An imported reply first seen on a page without its chat's entry is drawn
  // unnamed; it re-converts once the page holding the entry names its source.
  const imported = msg.importedFrom ? `imported:${msg.importedFrom.source ?? ""}:` : "";
  const scheduled = msg.scheduledTask
    ? `scheduled:${msg.scheduledTask.jobId}:${msg.scheduledTask.status}:${msg.scheduledTask.jobName}:`
    : "";
  const usage = msg.usage
    ? `${msg.usage.input ?? ""},${msg.usage.output ?? ""},${msg.usage.cacheRead ?? ""},${msg.usage.cacheWrite ?? ""},${msg.usage.calls ?? ""},${msg.usage.last?.input ?? ""},${msg.usage.last?.cacheRead ?? ""},${msg.usage.last?.cacheWrite ?? ""}`
    : "";
  const usageAccounting = msg.usageAccounting
    ? `${msg.usageAccounting.version},${msg.usageAccounting.epoch},${msg.usageAccounting.sinceCompaction.input},${msg.usageAccounting.sinceCompaction.output},${msg.usageAccounting.sinceCompaction.cacheRead},${msg.usageAccounting.sinceCompaction.cacheWrite}`
    : "";
  // The episode is derived from later rows, so the request row's own data
  // never changes when the outcome lands; without this the cache would keep
  // serving the "compacting" snapshot after completion.
  const episode = msg.compactionEpisode
    ? `episode:${msg.compactionEpisode.state}:${msg.compactionEpisode.compactionEntryId ?? ""}:${JSON.stringify(msg.compactionEpisode.completion ?? {})}:${msg.compactionEpisode.needless ?? ""}:${msg.compactionEpisode.reason ?? ""}:`
    : "";
  const systemSig = msg.compaction
    ? `compaction:${msg.compaction.id ?? ts}:${msg.compaction.episodeKey ?? ""}:${JSON.stringify(msg.compaction.completion ?? {})}`
    : msg.modelChange
      ? `model:${msg.modelChange.provider ?? ""}/${msg.modelChange.modelId ?? ""}:${msg.modelChange.credentialType ?? ""}:${msg.modelChange.thinkingLevel ?? ""}`
      : msg.thinkingChange
        ? `effort:${msg.thinkingChange.level ?? ""}`
        : msg.system
          ? `system:${msg.system.type}:${msg.system.severity}:${msg.system.rollupKey ?? ""}:${JSON.stringify(msg.system.data ?? {})}`
          : msg.historyOmission
            ? `history-omission:${msg.historyOmission.originalRole}:${msg.historyOmission.bytes ?? ""}`
            : "";
  const timelineSig =
    timelineBefore.length > 0
      ? `${timelineFingerprint(timelineBefore)}|${timelineFingerprint(timelineAfter)}`
      : timelineFingerprint(timelineAfter);
  let contentSig: string;
  if (typeof msg.content === "string") {
    contentSig = `s${msg.content.length}`;
  } else if (Array.isArray(msg.content)) {
    let sig = `a${msg.content.length}`;
    for (const b of msg.content) {
      const bt = (b as { type?: string }).type;
      if (bt === "text") {
        sig += `|t${(b as { text?: string }).text?.length ?? 0}`;
      } else if (bt === "tool_use" || bt === "toolCall") {
        sig += `|u${(b as { id?: string }).id ?? ""}`;
      } else if (bt === "tool_result") {
        const c = (b as { content?: unknown }).content;
        const len = typeof c === "string" ? c.length : Array.isArray(c) ? c.length : 0;
        const omission = isToolResultOmission(b.resultOmission) ? b.resultOmission : undefined;
        sig += `|r${(b as { tool_use_id?: string }).tool_use_id ?? ""}:${len}:${omission?.reason ?? ""}:${omission?.bytes ?? ""}`;
      } else if (bt === "image" || bt === "audio" || bt === "file") {
        // A file whose link is signed after the first paint (an older channel
        // message's photo, named by its media-store path) has to re-convert,
        // or the bubble keeps serving the first, link-less conversion.
        const url = (b as { url?: unknown }).url;
        sig += `|${bt === "image" ? "i" : bt}${typeof url === "string" ? url.length : 0}`;
      } else if (bt === "reasoning" || bt === "thinking") {
        sig += `|n${(b as { text?: string }).text?.length ?? 0}`;
      } else {
        sig += `|${bt ?? "?"}`;
      }
    }
    contentSig = sig;
  } else {
    contentSig = "0";
  }
  return `${role}:${mid}:${ts}:${locators}:${team}${reply}${live}${caller}${imported}${scheduled}${episode}${provider}/${model}:${usage}:${usageAccounting}:${systemSig}:${timelineSig}:${contentSig}`;
}

type FoldedTimelineRow = {
  message: RawChatMessage;
  sourceIndex: number;
  timelineBefore: RawSystemTimelineEntry[];
  timelineAfter: RawSystemTimelineEntry[];
};

/** These are the system-role rows that SystemMessage actually renders. Plain
 * system rows retain their existing standalone behaviour. Folding happens
 * only after assistant continuations have merged, so removing the visual row
 * cannot accidentally merge replies across a real transcript boundary. */
function isVisibleSystemTimelineEntry(message: RawChatMessage): boolean {
  return Boolean(
    message.historyOmission ||
    message.system ||
    (message.role === "system" &&
      (message.compaction || message.modelChange || message.thinkingChange)),
  );
}

function canCarrySystemTimeline(message: RawChatMessage): boolean {
  return (message.role === "user" || message.role === "assistant") && !message.system;
}

function findSystemTimelineCarrier(rows: FoldedTimelineRow[]): FoldedTimelineRow | undefined {
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    // Empty/error assistant rows are retained in transcripts but convert to no
    // UI message. Skip them here: attaching a notice to one would drop the
    // notice when that empty row is later filtered out.
    if (convertMessage(row.message, row.sourceIndex, row.timelineAfter) === null) {
      continue;
    }
    return canCarrySystemTimeline(row.message) ? row : undefined;
  }
  return undefined;
}

/** The operator's message the held entries were written for: the runtime
 * stamps a turn's own system entries with that turn's client id and writes
 * them just before its input, so the next row is theirs when it is a
 * rendered user row carrying the same client id. */
function ownsHeldSystemEntries(
  message: RawChatMessage,
  sourceIndex: number,
  held: readonly RawSystemTimelineEntry[],
): boolean {
  return (
    message.role === "user" &&
    canCarrySystemTimeline(message) &&
    message.clientId !== undefined &&
    message.clientId === held[0]?.message.clientId &&
    convertMessage(message, sourceIndex) !== null
  );
}

function foldSystemTimelineEntries(messages: RawChatMessage[]): FoldedTimelineRow[] {
  const rows: FoldedTimelineRow[] = [];
  // Entries with no row above them to fold onto. On a chat's first turn the
  // turn's own entries (the Sidekick lines) land ahead of the operator's
  // message; as rows of their own they pushed that message down the list, and
  // assistant-ui keys rows by position, so the optimistic bubble was unmounted
  // and a new one mounted as the transcript echo arrived: the bubble vanished
  // and bounced back in a second after the send (#837). Held here, they join
  // their message as its leading timeline, drawn in the same place. Anything
  // else ahead of them keeps its own row, exactly as before.
  let held: RawSystemTimelineEntry[] = [];
  const releaseHeld = () => {
    for (const entry of held) rows.push({ ...entry, timelineBefore: [], timelineAfter: [] });
    held = [];
  };

  for (let sourceIndex = 0; sourceIndex < messages.length; sourceIndex++) {
    const message = messages[sourceIndex];
    if (isVisibleSystemTimelineEntry(message)) {
      const carrier = findSystemTimelineCarrier(rows);
      if (carrier) {
        carrier.timelineAfter.push({ message, sourceIndex });
        continue;
      }
      if (message.clientId) {
        if (held.length > 0 && held[0].message.clientId !== message.clientId) releaseHeld();
        held.push({ message, sourceIndex });
        continue;
      }
    }

    if (held.length > 0 && !ownsHeldSystemEntries(message, sourceIndex, held)) releaseHeld();
    rows.push({ message, sourceIndex, timelineBefore: held, timelineAfter: [] });
    held = [];
  }

  releaseHeld();
  return rows;
}

const COMPACTION_STATUS_STATES = new Set<string>(UI_COMPACTION_STATUS_STATES);

function readCompactionStatus(message: RawChatMessage): string | undefined {
  if (
    message.system?.type !== "compaction" ||
    message.system.data?.source !== "compaction" ||
    message.system.data?.event !== "status"
  ) {
    return undefined;
  }
  const state = message.system.data.state;
  return typeof state === "string" && COMPACTION_STATUS_STATES.has(state) ? state : undefined;
}

function readCompactionOperationId(message: RawChatMessage): string | undefined {
  const operationId = message.system?.data?.operationId;
  return typeof operationId === "string" && operationId.trim()
    ? operationId.trim()
    : undefined;
}

function readNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function readCompactionCompletion(
  message: RawChatMessage,
): UiCompactionCompletion | undefined {
  if (readCompactionStatus(message) !== "completed") return undefined;
  const data = message.system?.data;
  if (!data) return undefined;

  const operationId = readCompactionOperationId(message);
  const reportStatus = data.reportStatus === "persisted" || data.reportStatus === "reportless"
    ? data.reportStatus
    : undefined;
  const reportIndexed = typeof data.reportIndexed === "boolean" ? data.reportIndexed : undefined;
  const details = data.details && typeof data.details === "object" && !Array.isArray(data.details)
    ? data.details as Record<string, unknown>
    : undefined;
  const rawReduction = details?.reductiveness && typeof details.reductiveness === "object" &&
      !Array.isArray(details.reductiveness)
    ? details.reductiveness as Record<string, unknown>
    : undefined;
  const sourcePrefixTokens = /* secret-scan-ok -- token count */ readNonNegativeInteger(
    rawReduction?.sourcePrefixTokens,
  );
  const replacementTokens = /* secret-scan-ok -- token count */ readNonNegativeInteger(
    rawReduction?.replacementTokens,
  );
  const savingsTokens = /* secret-scan-ok -- token count */ readNonNegativeInteger(
    rawReduction?.savingsTokens,
  );
  const reduction = sourcePrefixTokens !== undefined &&
      replacementTokens !== undefined &&
      savingsTokens !== undefined &&
      sourcePrefixTokens - replacementTokens === savingsTokens
    ? { sourcePrefixTokens, replacementTokens, savingsTokens }
    : undefined;

  if (!operationId && !reduction && !reportStatus && reportIndexed === undefined) return undefined;
  return {
    ...(operationId ? { operationId } : {}),
    ...(reduction ? { reduction } : {}),
    ...(reportStatus ? { reportStatus } : {}),
    ...(reportIndexed === undefined ? {} : { reportIndexed }),
  };
}

/**
 * The key the fold groups a lifecycle entry under: its operation id, or, for
 * entries older than the join key, the entry's own id. The marker pairing and
 * the fold must agree on it, which is why it is one function.
 */
function compactionEpisodeKey(message: RawChatMessage, index: number): string {
  return readCompactionOperationId(message) ?? `entry:${readTranscriptEntryId(message) ?? `idx-${index}`}`;
}

function attachCompactionCompletions(messages: RawChatMessage[]): RawChatMessage[] {
  let result = messages;
  const pendingByOperation = new Map<
    string,
    { operationId: string; runningIndex: number; dividerIndex?: number }
  >();
  const unassignedDividers: number[] = [];
  let latestStatusIndex = -1;

  const annotateMarker = (index: number, patch: Partial<UiCompactionMarker>) => {
    const marker = result[index].compaction;
    if (!marker) return;
    if (result === messages) result = [...messages];
    result[index] = { ...result[index], compaction: { ...marker, ...patch } };
  };

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    const status = readCompactionStatus(message);
    const operationId = readCompactionOperationId(message);

    if (message.compaction) {
      const pending = [...pendingByOperation.values()]
        .filter((candidate) => candidate.dividerIndex === undefined)
        .sort((left, right) => right.runningIndex - left.runningIndex)[0];
      if (pending) {
        pending.dividerIndex = index;
        annotateMarker(index, { episodeKey: pending.operationId });
      } else {
        unassignedDividers.push(index);
      }
      continue;
    }

    if (!status) continue;
    if (status === "running" && operationId) {
      pendingByOperation.set(operationId, { operationId, runningIndex: index });
      latestStatusIndex = index;
      continue;
    }

    if (status === "completed") {
      const completion = readCompactionCompletion(message);
      if (completion) {
        const pending = operationId ? pendingByOperation.get(operationId) : undefined;
        let dividerIndex = pending?.dividerIndex;
        if (dividerIndex === undefined) {
          const lowerBound = pending?.runningIndex ?? latestStatusIndex;
          for (let candidate = unassignedDividers.length - 1; candidate >= 0; candidate--) {
            if (unassignedDividers[candidate] <= lowerBound) break;
            dividerIndex = unassignedDividers[candidate];
            unassignedDividers.splice(candidate, 1);
            break;
          }
        }
        if (dividerIndex !== undefined) {
          annotateMarker(dividerIndex, {
            completion,
            episodeKey: compactionEpisodeKey(message, index),
          });
        }
      }
    }

    if (operationId) pendingByOperation.delete(operationId);
    latestStatusIndex = index;
  }

  return result;
}

/**
 * Compaction status entries are an append-only lifecycle in the transcript.
 * Render only its latest live edge. Terminal entries close the indicator but
 * remain durable, while their transcript sequences are folded onto a visible
 * neighbour so history pagination keeps its exact floor.
 */
/**
 * Fold every compaction status entry into ONE row per episode.
 *
 * The row kept is the episode's FIRST edge -- the request, where there is one --
 * and it carries the derived phase. That is what lets the rendered component
 * survive `requested -> running -> completed` without remounting: the surviving
 * row's identity never moves, only its phase does. Keeping the LATEST edge
 * instead, as this did before the 2026-09-16 episode work, changed the rendered
 * entry id at every transition and tore the component down mid-animation.
 *
 * Dropped edges hand their transcript sequences to the surviving row (or to the
 * next visible row when the episode is entirely retired), so the load-older
 * pagination floor stays exact.
 *
 * An unclosed episode with a later durable row after it is stale -- the process
 * that was compacting died -- and is retired rather than rendered. Optimistic
 * queued rows carry no sequence, so they cannot hide a genuinely live one.
 */
function foldCompactionStatusLifecycle(messages: RawChatMessage[]): RawChatMessage[] {
  const annotatedMessages = attachCompactionCompletions(messages);

  type EpisodeRow = { index: number; seq: number; edge: CompactionStatusEdge };
  type EpisodeGroup = { key: string; rows: EpisodeRow[] };
  const groups = new Map<string, EpisodeGroup>();
  const groupOfIndex = new Map<number, EpisodeGroup>();
  for (let index = 0; index < annotatedMessages.length; index++) {
    const message = annotatedMessages[index];
    const state = readCompactionStatus(message);
    if (!state || !isCompactionStatusState(state)) continue;
    const operationId = readCompactionOperationId(message);
    const entryId = readTranscriptEntryId(message) ?? `idx-${index}`;
    const key = compactionEpisodeKey(message, index);
    let group = groups.get(key);
    if (!group) {
      group = { key, rows: [] };
      groups.set(key, group);
    }
    const completion = readCompactionCompletion(message);
    group.rows.push({
      index,
      seq: message.transcriptSeqs?.[0] ?? Number.MAX_SAFE_INTEGER,
      edge: {
        id: entryId,
        state,
        ...(operationId ? { operationId } : {}),
        requestSource: message.system?.data?.requestSource,
        autoCause: message.system?.data?.autoCause,
        requestedBy: message.system?.data?.requestedBy,
        requestedAt: message.system?.data?.requestedAt,
        reason: message.system?.data?.reason,
        needless: message.system?.data?.needless,
        ...(completion ? { completion } : {}),
      },
    });
    groupOfIndex.set(index, group);
  }
  if (groups.size === 0) {
    return annotatedMessages;
  }
  // The runtime's transcript sequence is the episode's real order. A refetch or
  // a reconnect may hand the edges back in any order, and reading identity and
  // phase off the delivered order made both of them depend on it: an episode
  // delivered `running` before `requested` took the running entry's id, which
  // is the rendered row's React key, and remounted the card mid-episode.
  for (const group of groups.values()) {
    group.rows.sort((left, right) => left.seq - right.seq || left.index - right.index);
  }

  const isOwnMarker = (message: RawChatMessage, episodeKey: string) =>
    Boolean(message.compaction && message.compaction.episodeKey === episodeKey);

  // The row each episode keeps, and the episode state it renders.
  const keptIndex = new Map<number, CompactionEpisode>();
  // The compaction boundary marker each kept episode produced, folded onto it:
  // the episode's result state IS the boundary divider, so the marker row
  // itself is dropped and its entry id travels on the episode instead.
  const claimedMarkerIndex = new Map<number, number>();
  for (const group of groups.values()) {
    const derived = deriveCompactionEpisode(group.rows.map((row) => row.edge));
    if (!derived) continue;
    // The row the episode is drawn on is its earliest edge -- the request -- at
    // whatever position the page delivered it.
    const anchor = group.rows[0].index;
    // ... and "after the episode", for the staleness rule, is after every one
    // of its rows, which is a position and so the greatest index, not the last.
    const lastIndex = group.rows.reduce((max, row) => Math.max(max, row.index), -1);
    if (isOpenCompactionState(derived.state)) {
      // Unclosed. Render it only while nothing proves it stale. The episode's
      // own boundary marker is not proof: it lands moments before the completed
      // edge, and retiring the episode for that instant would flash the bare
      // divider between the working bar and the result.
      const staleAfter = annotatedMessages
        .slice(lastIndex + 1)
        .some((message) =>
          (message.transcriptSeqs?.length ?? 0) > 0 && !isOwnMarker(message, group.key),
        );
      if (staleAfter) continue;
    }
    let episode = derived;
    // Wherever the marker sits: after the running edge in the ordinary
    // sequence, or just before a completed edge that arrived with no running
    // edge in the window (attachCompactionCompletions pairs both shapes).
    const markerIndex = annotatedMessages.findIndex((message) => isOwnMarker(message, group.key));
    if (markerIndex >= 0) {
      const markerId = annotatedMessages[markerIndex].compaction?.id;
      claimedMarkerIndex.set(markerIndex, anchor);
      if (markerId) episode = { ...episode, compactionEntryId: markerId };
    }
    keptIndex.set(anchor, episode);
  }
  const claimedMarkerOfAnchor = new Map<number, RawChatMessage>();
  for (const [markerIndex, anchor] of claimedMarkerIndex) {
    claimedMarkerOfAnchor.set(anchor, annotatedMessages[markerIndex]);
  }

  const result: RawChatMessage[] = [];
  let coveredSeqs: number[] = [];

  for (let index = 0; index < annotatedMessages.length; index++) {
    const message = annotatedMessages[index];
    const episode = keptIndex.get(index);
    const isStatusRow = groupOfIndex.has(index);
    if ((isStatusRow && !episode) || claimedMarkerIndex.has(index)) {
      coveredSeqs.push(...(message.coveredSeqs ?? []), ...(message.transcriptSeqs ?? []));
      continue;
    }

    const claimedMarker = claimedMarkerOfAnchor.get(index);
    const carried = episode
      ? {
          ...message,
          compactionEpisode: episode,
          // The card now contains the boundary entry too, so a link to it
          // resolves to this card.
          ...(claimedMarker?.entryLocators?.length
            ? { entryLocators: [...(message.entryLocators ?? []), ...claimedMarker.entryLocators] }
            : {}),
        }
      : message;

    if (coveredSeqs.length > 0) {
      result.push({
        ...carried,
        coveredSeqs: [...coveredSeqs, ...(carried.coveredSeqs ?? [])],
      });
      coveredSeqs = [];
    } else {
      result.push(carried);
    }
  }

  if (coveredSeqs.length > 0 && result.length > 0) {
    const last = result[result.length - 1];
    result[result.length - 1] = {
      ...last,
      coveredSeqs: [...(last.coveredSeqs ?? []), ...coveredSeqs],
    };
  }
  return result;
}

/** Approval families that arrive as an append-only lifecycle keyed by one id. */
const APPROVAL_LIFECYCLES = [
  { type: "exec-approval", idKey: "approvalId" },
  { type: "vault-approval", idKey: "requestId" },
  { type: "permission-request", idKey: "requestId" },
  // A share join request's card (D6): requested, then approved, refused or expired.
  { type: "share-request", idKey: "requestId" },
  // A sign-in with GitHub started from the chat: pending, then done, declined, expired or failed.
  { type: "provider-sign-in", idKey: "signInId" },
] as const;

/** Namespaced so two families can never collide on a shared id value. */
function readApprovalLifecycleId(message: RawChatMessage): string | undefined {
  const family = APPROVAL_LIFECYCLES.find((row) => row.type === message.system?.type);
  if (!family) return undefined;
  const id = message.system?.data?.[family.idKey];
  return typeof id === "string" && id.trim() ? `${family.type}:${id}` : undefined;
}

/** Approval entries form an append-only requested/resolved/completed
 * lifecycle. Keep only the latest state for each approval while preserving
 * every covered transcript sequence for pagination and rewind addressing. */
function foldApprovalLifecycles(messages: RawChatMessage[]): RawChatMessage[] {
  const latestById = new Map<string, number>();
  for (let index = 0; index < messages.length; index++) {
    const id = readApprovalLifecycleId(messages[index]);
    if (id) latestById.set(id, index);
  }
  if (latestById.size === 0) return messages;

  const result: RawChatMessage[] = [];
  let coveredSeqs: number[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    const id = readApprovalLifecycleId(message);
    if (id && latestById.get(id) !== index) {
      coveredSeqs.push(...(message.coveredSeqs ?? []), ...(message.transcriptSeqs ?? []));
      continue;
    }
    result.push(
      coveredSeqs.length > 0
        ? {
            ...message,
            coveredSeqs: [...coveredSeqs, ...(message.coveredSeqs ?? [])],
          }
        : message,
    );
    coveredSeqs = [];
  }
  if (coveredSeqs.length > 0 && result.length > 0) {
    const last = result[result.length - 1];
    result[result.length - 1] = {
      ...last,
      coveredSeqs: [...(last.coveredSeqs ?? []), ...coveredSeqs],
    };
  }
  return result;
}

/**
 * System entries the runtime writes for the model alone. The web chat draws
 * nothing for them, so they are no row of its own either.
 *
 * `agent-turn-context` is the trailing model context (#888,
 * `runtime/src/agents/pi-embedded-runner/trailing-model-context.ts`): written
 * after the operator's message, and again in the middle of a reply when its
 * text changes, which Speak back makes it do once `audio_say` has spoken (#748).
 * Kept as a row, that second copy stood between the player and the reply text
 * and cut one reply into two: the spoken words were drawn twice and the newest
 * assistant row held no clip, so the player never played (mai, 2026-10-02).
 *
 * `panel-event` is what the person did with the tabs beside the chat
 * (private-repo/1p/plans/panels/): told to the agent silently, never shown (ruling 12). It
 * can be steered into a running turn, where a row of its own would split the
 * reply the same way.
 *
 * `card-edit` says which fields of a card the person changed since the agent last saw them (private-repo task
 * card-edits-reach-the-agent): for the model only, steered into a running turn as `panel-event` is.
 *
 * `share-announcement` is what a share member sent or what happened to a send
 * (private-repo/1p/plans/shared-documents/ D5): for the model only, and it too can be steered
 * into a running turn. `share-wake` is NOT here: it starts a turn and is a row
 * drawn as nothing, so the reply it starts never merges into the one before.
 *
 * `pinned-files` is the full text of the files pinned to a session (arc), written
 * before its first model call and again after each compaction, which can be in
 * the middle of a reply that resumes after one, where a row would split it.
 *
 * `context-notice` tells the agent how full its context is (60, 80, 90%). The
 * runtime places it between two calls of one reply, after a tool batch, as it
 * places the pinned files.
 *
 * `compaction-warning` is the warning that the conversation is near its compaction point: a passive entry for the model
 * alone, placed the same way, between two calls of one reply. It draws no card (`ENTRY_TYPES_WITH_NO_CARD`,
 * system-entry-visibility.ts), but a row that draws nothing still stands between rows, so it is dropped here: it never
 * splits a reply, or a run of settings notices that are collapsed to the newest.
 */
const MODEL_ONLY_SYSTEM_ENTRY_TYPES: ReadonlySet<string> = new Set([
  "agent-turn-context",
  "pinned-files",
  "context-notice",
  "compaction-warning",
  "panel-event",
  "card-edit",
  "share-announcement",
]);

/**
 * An Always wake reaches the agent as the member's input (their provenance, so
 * the turn runs as theirs), marked `sourceTool: "share-wake"`: it is the
 * wake's prompt for the model, not the member's words, which arrive as rows of
 * their own. The chat draws nothing for it, as for Wake now's typed entry
 * (operator, 2026-10-27: "that's not something i want to see in my ui").
 */
const SHARE_WAKE_SOURCE_TOOL = "share-wake";

function isModelOnlySystemEntry(message: RawChatMessage): boolean {
  if (message.remotePeer?.sourceTool === SHARE_WAKE_SOURCE_TOOL) return true;
  return message.system !== undefined && MODEL_ONLY_SYSTEM_ENTRY_TYPES.has(message.system.type);
}

/** How far from the tail a compaction's entries are looked for: its few entries sit with the last rows. */
const COMPACTION_EDGE_LOOKBACK = 400;

/**
 * The status entries a transcript holds for one compaction episode, as their states in order.
 * Empty when it holds none, which is how the tab knows its live record is still all there is
 * of the episode. Looks from the tail, where a compaction's entries are.
 */
export function compactionEdgeStatesFor(messages: readonly RawChatMessage[], operationId: string): string[] {
  const states: string[] = [];
  const wanted = operationId.trim();
  if (!wanted) return states;
  for (let index = messages.length - 1; index >= 0 && messages.length - index <= COMPACTION_EDGE_LOOKBACK; index--) {
    const message = messages[index];
    const state = readCompactionStatus(message);
    if (state && readCompactionOperationId(message) === wanted) states.unshift(state);
  }
  return states;
}

/** The highest transcript sequence among the rows, 0 when none has one (an empty or still loading transcript). */
export function maxTranscriptSeqOf(messages: readonly RawChatMessage[]): number {
  let max = 0;
  for (const message of messages) {
    for (const seq of message.transcriptSeqs ?? []) if (seq > max) max = seq;
  }
  return max;
}

/** One compaction status entry of an episode: its transcript sequence and its state. */
export type TranscriptCompactionEdge = { seq: number; state: string };

/**
 * The compaction episodes the transcript holds near its tail, each with its status entries in transcript order, by the
 * key the fold groups them under (the operation id, or the entry's own id for an entry written before there was one). A
 * tab that began a live record at a position in the transcript reads this for the compaction that was written since,
 * without having to know the id it carries: the runtime names one episode one id on every path since commit 9e3c3dfc61,
 * and a runtime before that could announce it under one id and write its entries under another. What counts as the
 * record's own episode is the caller's (`hooks/useLiveCompaction.ts`).
 */
export function compactionEpisodesInTail(messages: readonly RawChatMessage[]): Array<{ key: string; edges: TranscriptCompactionEdge[] }> {
  const groups = new Map<string, TranscriptCompactionEdge[]>();
  for (let index = messages.length - 1; index >= 0 && messages.length - index <= COMPACTION_EDGE_LOOKBACK; index--) {
    const message = messages[index];
    const state = readCompactionStatus(message);
    if (!state) continue;
    const key = compactionEpisodeKey(message, index);
    const edge = { seq: Math.max(0, ...(message.transcriptSeqs ?? [])), state };
    const edges = groups.get(key);
    if (edges) edges.unshift(edge);
    else groups.set(key, [edge]);
  }
  // Read from the tail, so the episodes were met newest first: oldest first, as the transcript has them.
  return [...groups]
    .map(([key, edges]) => ({ key, edges: edges.sort((left, right) => left.seq - right.seq) }))
    .reverse();
}

/**
 * Whether the transcript already draws an open compaction: its newest status entry is `requested` or `running`, and no
 * durable row stands after it, which is the fold's own test for an entry that is still live and not left behind by a
 * process that died (see `foldCompactionStatusLifecycle`). The compaction's boundary marker is not such a row: it lands
 * moments before the completed entry. A live record adds nothing beside one, so the converter draws only the entries.
 */
function transcriptHoldsOpenCompaction(messages: readonly RawChatMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0 && messages.length - index <= COMPACTION_EDGE_LOOKBACK; index--) {
    const message = messages[index];
    const state = readCompactionStatus(message);
    if (state) return isOpenCompactionState(state);
    if (message.compaction) continue;
    if ((message.transcriptSeqs?.length ?? 0) > 0) return false;
  }
  return false;
}

/**
 * The status row that stands in for a compaction whose durable entries are not written yet (see
 * `LiveCompaction`): no transcript sequence, so it sorts after everything the transcript holds, and
 * the same shape the runtime's own entries have, so the fold below treats it as the episode's edge.
 */
function liveCompactionRow(live: LiveCompaction): RawChatMessage {
  return {
    role: "system",
    content: `[system] Conversation compaction ${live.stage === "requested" ? "requested" : "running"}.`,
    messageId: "live-compaction",
    entryLocators: [{ entryId: "live-compaction" }],
    system: {
      type: "compaction",
      severity: "info",
      data: {
        source: "compaction",
        event: "status",
        state: live.stage,
        ...(live.operationId ? { operationId: live.operationId } : {}),
        ...(live.requestSource ? { requestSource: live.requestSource } : {}),
        ...(live.autoCause ? { autoCause: live.autoCause } : {}),
      },
    },
  } as RawChatMessage;
}

export type ConvertOptions = {
  /**
   * The compaction the tab is showing from live signals: drawn as one more status row at the tail,
   * and dropped the moment the transcript draws the compaction itself, so the card is one component
   * through one path whichever of the two knows the episode. That is when the transcript holds an
   * entry with the record's operation id, and also when it already draws an open compaction under
   * any id: a chat compacts once at a time, so that is this compaction, however its entries are
   * named (a record that was never named, or one the runtime announced under another id).
   */
  liveCompaction?: LiveCompaction | null;
};

export function convertToThreadMessages(messages: RawChatMessage[], options: ConvertOptions = {}): ThreadMessageLike[] {
  // First pass: drop what is for the model alone, so it can never stand
  // between two rows of one reply; then reduce durable approval and
  // compaction lifecycle rows to their latest visible state.
  const withApprovals = foldApprovalLifecycles(messages.filter((message) => !isModelOnlySystemEntry(message)));
  const live = options.liveCompaction;
  const withLive =
    live &&
    !(live.operationId && compactionEdgeStatesFor(withApprovals, live.operationId).length > 0) &&
    !transcriptHoldsOpenCompaction(withApprovals)
      ? [...withApprovals, liveCompactionRow(live)]
      : withApprovals;
  const withCompactionStatus = foldCompactionStatusLifecycle(withLive);

  // Second pass: pair tool_result content with preceding assistant messages
  const paired = pairToolResults(withCompactionStatus);

  // Third pass: hide a duplicated synthetic tools-load continuation only
  // when its successful, scheduled tool result is already rendered inside the
  // preceding assistant activity. This makes the final continuation response
  // adjacent so the normal assistant merge can keep the whole run together.
  const withoutDuplicateToolsLoadedRows = collapseToolsLoadedContinuations(paired);
  // ... and the runtime's exec-event entries, which resume a reply after a
  // yielded command and are no turn of their own.
  const withoutExecResumeRows = collapseExecResumeEntries(withoutDuplicateToolsLoadedRows);

  // Fourth pass: merge consecutive assistant messages into one. A stopped or
  // failed attempt with nothing to read is emptied first, so it folds into the
  // answer after it or draws nothing, instead of a bare "Stopped attempt" card.
  const merged = mergeConsecutiveAssistant(
    silenceUnreadableFailedFragments(withoutExecResumeRows, convertContentBlocks),
  );

  // Interruption notices that sit next to each other say one thing: keep the
  // latest. Done on the rows, before they fold, so a notice in a timeline and
  // one standing alone are treated alike.
  const rendersRow = (row: RawChatMessage, index: number) =>
    !drawsNothingForOperator(row.system) && convertMessage(row, index) !== null;
  // The same for a session's compaction settings being changed again and again between two turns: the newest notice
  // says what they are, shown alone (lib/settings-notices.ts).
  const withoutRepeatedNotices = collapseCompactionSettingsNotices(
    collapseInterruptionNotices(merged, rendersRow),
    rendersRow,
  );

  // Fifth pass: keep rendered system markers out of assistant-ui's indexed
  // message list when there is a stable row immediately before them. They are
  // rendered after that row instead, preserving chronology without shifting
  // or remounting every message below the insertion point.
  const foldedRows = foldSystemTimelineEntries(withoutRepeatedNotices);

  const result: ThreadMessageLike[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < foldedRows.length; i++) {
    const { message: m, sourceIndex, timelineBefore, timelineAfter } = foldedRows[i];
    const baseId = stableMessageId(m, sourceIndex);
    // assistant-ui hard-crashes (MessageRepository performOp/link) if two
    // messages in one array share an id. Distinct rows CAN race into the same
    // stable id -- e.g. a live team-chat preview alongside its durable row
    // before reconciliation retires the preview. Disambiguate every repeat
    // with a suffix derived from ROW IDENTITY (not position), so a repeated
    // row keeps its id and cache entry as siblings enter and leave the render
    // window; the duplicate heals on the next reconciled fetch.
    let id = baseId;
    if (seenIds.has(id)) {
      id = `${baseId}~${m.messageId ?? i}`;
      for (let n = 2; seenIds.has(id); n++) id = `${baseId}~${m.messageId ?? i}~${n}`;
    }
    const fp = fingerprint(m, timelineAfter, timelineBefore);
    seenIds.add(id);

    const cached = convertedCache.get(id);
    if (cached && cached.fingerprint === fp) {
      // Same content as last time -- reuse the reference. assistant-ui sees
      // an unchanged message and skips its entire render subtree.
      result.push(cached.converted);
      continue;
    }
    const converted = convertMessage(m, sourceIndex, timelineAfter, timelineBefore);
    if (converted) {
      const withId = converted.id === id ? converted : { ...converted, id };
      convertedCache.set(id, { fingerprint: fp, converted: withId });
      result.push(withId);
    }
  }

  // Periodic GC: drop entries for messages that have scrolled out of the
  // window and aren't being asked for. Only runs when the cache grows past
  // a threshold so we don't pay the cost on the hot streaming path.
  if (convertedCache.size > CACHE_GC_THRESHOLD) {
    for (const key of convertedCache.keys()) {
      if (!seenIds.has(key)) convertedCache.delete(key);
    }
  }

  // Identity-preserving array: if every entry is === to the previous output's
  // corresponding entry, return the previous reference. This lets assistant-ui
  // bail out of its messages-changed diff on renders where nothing actually
  // changed (idle re-renders driven by unrelated context updates).
  if (result.length === prevOutput.length) {
    let allSame = true;
    for (let i = 0; i < result.length; i++) {
      if (result[i] !== prevOutput[i]) {
        allSame = false;
        break;
      }
    }
    if (allSame) return prevOutput;
  }
  prevOutput = result;
  return result;
}

function toolResultText(content: ChatContentBlock["content"]): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  return content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n");
}

/**
 * The runtime resumes after tools_load by inserting a synthetic user row.
 * Successful tools_load results already render the same status card inside
 * the assistant activity, so that row is both duplicate UI and an artificial
 * boundary between two halves of one agent run.
 *
 * Keep this deliberately narrow: the immediately preceding assistant must
 * contain a successful tools_load result whose auto-continuation was actually
 * scheduled, and the marker itself must contain valid JSON. Failed loads,
 * malformed marker-looking text, window-start markers, and all real user or
 * system boundaries remain untouched.
 */
/**
 * A command run with a yield ends the model's turn while it runs; when it
 * finishes the runtime writes a typed `exec-event` system entry and resumes
 * the agent in a new turn. The entry is the runtime's own bookkeeping, not a
 * new conversation turn, so it is no boundary between the reply's cards:
 * the streaming merge keeps adding to the reply across it, and the converter
 * folds it into the reply the way it folds a tools-load continuation
 * (operator, 2026-09-06).
 */
export function isExecResumeEntry(msg: RawChatMessage): boolean {
  return msg.system?.type === "exec-event";
}

function collapseExecResumeEntries(messages: RawChatMessage[]): RawChatMessage[] {
  const result: RawChatMessage[] = [];
  for (const msg of messages) {
    const previous = result.length > 0 ? result[result.length - 1] : null;
    if (!isExecResumeEntry(msg) || !previous || previous.role !== "assistant") {
      result.push(msg);
      continue;
    }
    // Hidden, its seqs kept only for the pagination floor: delete, rewind and
    // fork target the visible assistant records, not the runtime's entry.
    const coveredSeqs = [
      ...(previous.coveredSeqs ?? []),
      ...(msg.coveredSeqs ?? []),
      ...(msg.transcriptSeqs ?? []),
    ];
    if (coveredSeqs.length > 0) result[result.length - 1] = { ...previous, coveredSeqs };
  }
  return result;
}

function collapseToolsLoadedContinuations(messages: RawChatMessage[]): RawChatMessage[] {
  const result: RawChatMessage[] = [];

  for (const msg of messages) {
    if (msg.role !== "user" || !isValidToolsLoadedMarker(extractPlainText(msg.content))) {
      result.push(msg);
      continue;
    }

    const previous = result.length > 0 ? result[result.length - 1] : null;
    if (!previous || !hasScheduledToolsLoad(previous)) {
      result.push(msg);
      continue;
    }

    // Preserve the hidden row's sequence only for pagination accounting. It
    // must not enter transcriptSeqs: delete/rewind/fork actions target the
    // visible assistant records, not this runtime-authored user continuation.
    const coveredSeqs = [
      ...(previous.coveredSeqs ?? []),
      ...(msg.coveredSeqs ?? []),
      ...(msg.transcriptSeqs ?? []),
    ];
    if (coveredSeqs.length > 0) {
      result[result.length - 1] = { ...previous, coveredSeqs };
    }
  }

  return result;
}

function hasScheduledToolsLoad(message: RawChatMessage): boolean {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return false;

  const toolsLoadCallIds = new Set<string>();
  for (const block of message.content) {
    if (
      (block.type === "tool_use" || block.type === "toolCall") &&
      block.name === "tools_load" &&
      typeof block.id === "string"
    ) {
      toolsLoadCallIds.add(block.id);
    }
  }
  if (toolsLoadCallIds.size === 0) return false;

  return message.content.some((block) => {
    if (
      block.type !== "tool_result" ||
      block.is_error === true ||
      typeof block.tool_use_id !== "string" ||
      !toolsLoadCallIds.has(block.tool_use_id)
    ) {
      return false;
    }
    const resultText = toolResultText(block.content);
    return resultText != null && isScheduledToolsLoadResult(resultText);
  });
}

/**
 * Merge consecutive assistant messages into a single message. The runtime
 * stores each API turn as a separate message, but in the UI we want one
 * cohesive assistant bubble that contains all text and tool calls together.
 */
/**
 * Whether an assistant row puts anything on screen, decided by the same
 * `convertContentBlocks` the renderer uses, so the merge cannot disagree with
 * the converter about which rows are visible. `convertMessage` normalises a
 * string body to a single text block before converting, and so does this.
 */
function assistantRendersContent(msg: RawChatMessage): boolean {
  const blocks: ChatContentBlock[] =
    typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : msg.content;
  return convertContentBlocks(blocks).length > 0;
}

/**
 * A failed attempt's partial is not another API turn of the same reply -- it is
 * a discarded generation the retry replaced. Merging it into the successful
 * bubble is what put the same answer on screen twice in slightly different
 * words, with nothing marking either copy (#510).
 *
 * Only a fragment that RENDERS is held apart. The overwhelming majority of
 * failed rows carry no content at all -- a provider 429 or 401 that landed
 * before a single token, ~90% of them on the box this was measured on -- and
 * splitting those out would drop them at the converter's empty-message check,
 * losing their real token usage from the footer and putting nothing on screen
 * in exchange.
 */
function isRenderedFailedAttempt(msg: RawChatMessage): boolean {
  return msg.failedAttempt !== undefined && assistantRendersContent(msg);
}

function mergeConsecutiveAssistant(messages: RawChatMessage[]): RawChatMessage[] {
  const result: RawChatMessage[] = [];

  for (const msg of messages) {
    if (msg.role !== "assistant") {
      result.push(msg);
      continue;
    }

    const prev = result.length > 0 ? result[result.length - 1] : null;
    if (prev?.role !== "assistant") {
      result.push(msg);
      continue;
    }

    // Neither direction: a fragment must not absorb the answer that replaced
    // it, and must not be absorbed by it.
    if (isRenderedFailedAttempt(msg) || isRenderedFailedAttempt(prev)) {
      result.push(msg);
      continue;
    }

    // A remote live voice line is another speaker's, and each is its own
    // utterance with its own time: never folded into the agent's reply, nor
    // into the line before it.
    if (msg.remoteLiveVoice || prev.remoteLiveVoice) {
      result.push(msg);
      continue;
    }

    // An imported reply is the source's: never folded into the agent's own
    // reply, nor the agent's into it. Two of the source's in a row stay one
    // reply, as they were in the source.
    if (!!msg.importedFrom !== !!prev.importedFrom || msg.importedFrom?.source !== prev.importedFrom?.source) {
      result.push(msg);
      continue;
    }

    // A scheduled task's post answers nobody: never folded into the reply
    // before it, nor anything into it, and two posts stay two.
    if (msg.scheduledTask || prev.scheduledTask) {
      result.push(msg);
      continue;
    }

    // A message between agents is its own row, whatever role the runtime stored it with: the thread draws it as a
    // card, and the thread layout (lib/thread-layout) tells it from the agent's own reply by its record. Folded in,
    // an outgoing record kept the reply's record (none) and lost its own, and its words drew as a paragraph of the reply.
    if (msg.teamChat || prev.teamChat) {
      result.push(msg);
      continue;
    }

    // A system entry the runtime stored with the assistant role (a Stop's
    // "[Response interrupted ...]" notice is one) is a notice, not another
    // message of the reply. Merged in, it lost its marker and its own time: the
    // badge was drawn from the notice's text alone and showed no time, and the
    // reply's footer named the notice's `gateway-injected` model. The other way
    // round the reply that followed took the notice's marker and was drawn as
    // the notice. Kept apart, it is folded onto the row above as a timeline
    // entry and drawn from its marker.
    if (msg.system || prev.system) {
      result.push(msg);
      continue;
    }

    // Merge msg into prev -- normalise both to content block arrays
    const prevBlocks: ChatContentBlock[] =
      typeof prev.content === "string" ? [{ type: "text", text: prev.content }] : [...prev.content];
    const msgBlocks: ChatContentBlock[] =
      typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : [...msg.content];

    // The join is kept: the first block of the row that comes in starts a
    // further message of the same reply, and the card draws a rule there.
    if (prevBlocks.length > 0 && msgBlocks.length > 0) {
      msgBlocks[0] = { ...msgBlocks[0], messageStart: true };
    }
    result[result.length - 1] = {
      ...prev,
      content: [...prevBlocks, ...msgBlocks],
      // Cleared, not inherited. `...prev` would carry a marker forward onto a
      // row that no longer is one: the only failed rows that reach a merge are
      // the content-less ones, so nothing failed is on screen in the result and
      // marking it would put the banner over a successful answer.
      failedAttempt: undefined,
      // Keep the latest timestamp/model identity, but aggregate provider usage
      // across every model call folded into this one cohesive assistant reply.
      createdAt: msg.createdAt ?? prev.createdAt,
      provider: msg.provider ?? prev.provider,
      model: msg.model ?? prev.model,
      usage: mergeAssistantUsage(prev.usage, msg.usage),
      // The ledger is already cumulative within its compaction epoch. The
      // latest snapshot wins; adding snapshots would double-count every prior
      // call folded into this cohesive reply.
      usageAccounting: msg.usageAccounting ?? prev.usageAccounting,
      transcriptSeqs: [...(prev.transcriptSeqs ?? []), ...(msg.transcriptSeqs ?? [])],
      entryLocators: mergeEntryLocators(prev.entryLocators, msg.entryLocators),
      coveredSeqs: [...(prev.coveredSeqs ?? []), ...(msg.coveredSeqs ?? [])],
    };
  }

  return result;
}

function mergeAssistantUsage(
  previous: RawChatMessage["usage"],
  next: RawChatMessage["usage"],
): RawChatMessage["usage"] {
  if (!previous) return next;
  if (!next) return previous;

  const merged: NonNullable<RawChatMessage["usage"]> = {};
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    if (previous[key] !== undefined || next[key] !== undefined) {
      merged[key] = (previous[key] ?? 0) + (next[key] ?? 0);
    }
  }
  // The count of calls folded in, and the newest call's own buckets: the
  // footer reads the last prompt from them, the sums say what was paid.
  merged.calls = (previous.calls ?? 1) + (next.calls ?? 1);
  // Its own buckets are the last prompt only when the row is one call; a row that sums several (a harness turn's) has
  // no last call of its own, and none is shown.
  if (next.last) {
    merged.last = next.last;
  } else if (next.calls === undefined) {
    merged.last = {
      ...(next.input !== undefined ? { input: next.input } : {}),
      ...(next.cacheRead !== undefined ? { cacheRead: next.cacheRead } : {}),
      ...(next.cacheWrite !== undefined ? { cacheWrite: next.cacheWrite } : {}),
    };
  }
  return merged;
}

/**
 * Merges tool result messages into the preceding assistant message's content
 * array, so that convertContentBlocks can pair them with their tool-call parts.
 *
 * Handles two transcript formats:
 *
 * 1. Anthropic API format:
 *      assistant: [text, tool_use]
 *      user: [tool_result]            (role=user, content is tool_result blocks)
 *
 * 2. Player One internal format:
 *      assistant: [text, toolCall]
 *      toolResult: { toolCallId, toolName, content, isError }  (role=toolResult)
 */
function pairToolResults(messages: RawChatMessage[]): RawChatMessage[] {
  const result: RawChatMessage[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];

    // Format 2: Player One toolResult role -- synthesise a tool_result block
    // and merge it into the preceding assistant message.
    if (msg.role === "toolResult" && msg.toolCallId) {
      if (result.length > 0) {
        const prev = result[result.length - 1];
        if (prev.role === "assistant" && Array.isArray(prev.content)) {
          const resultBlock: ChatContentBlock = {
            type: "tool_result",
            tool_use_id: msg.toolCallId,
            content: msg.content,
            is_error: msg.isError ?? false,
            ...(msg.toolResultOmission ? { resultOmission: msg.toolResultOmission } : {}),
          };
          result[result.length - 1] = {
            ...prev,
            content: [...prev.content, resultBlock],
            transcriptSeqs: [...(prev.transcriptSeqs ?? []), ...(msg.transcriptSeqs ?? [])],
            entryLocators: mergeEntryLocators(prev.entryLocators, msg.entryLocators),
          };
          continue;
        }
      }
      // No preceding assistant message -- skip (shouldn't happen in practice)
      continue;
    }

    // Format 1: Anthropic API tool_result user messages
    if (msg.role === "user" && Array.isArray(msg.content)) {
      const allToolResults = msg.content.every((b) => b.type === "tool_result");
      if (allToolResults && result.length > 0) {
        const prev = result[result.length - 1];
        if (prev.role === "assistant" && Array.isArray(prev.content)) {
          result[result.length - 1] = {
            ...prev,
            content: [...prev.content, ...msg.content],
            transcriptSeqs: [...(prev.transcriptSeqs ?? []), ...(msg.transcriptSeqs ?? [])],
            entryLocators: mergeEntryLocators(prev.entryLocators, msg.entryLocators),
          };
          continue;
        }
      }
    }

    result.push(msg);
  }

  return result;
}
