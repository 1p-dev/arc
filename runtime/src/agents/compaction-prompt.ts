import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  DEFAULT_CHECKPOINT_OUTPUT_ALLOWANCE_TOKENS,
  DEFAULT_REPORT_OUTPUT_ALLOWANCE_TOKENS,
} from "./compaction-policy.js";
import {
  readCompactionPromptAsset,
  renderPromptTemplate,
  type CompactionPromptAssetFilename,
} from "./compaction-prompt-assets.js";

export const PLAYER_ONE_COMPACTION_PURPOSE_MARKER = "player-one-compaction-purpose:v2";
/** First line of the instruction of a compaction call that reuses the turn's request (compaction-cache-call-prompt.ts). */
export const PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER = "player-one-compaction-purpose:cache-call-v1";
export const PLAYER_ONE_COMPACTION_REQUEST_OPEN_TAG = '<player-one-compaction-request version="2">';
export const PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_TOKENS = DEFAULT_CHECKPOINT_OUTPUT_ALLOWANCE_TOKENS; // secret-scan-ok -- token target
export const PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_CHARS = PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_TOKENS * 4;
/** @deprecated New compactions generate only PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_TOKENS. */
export const PLAYER_ONE_COMPACTION_HISTORY_TARGET_TOKENS = DEFAULT_REPORT_OUTPUT_ALLOWANCE_TOKENS; // secret-scan-ok -- deprecated token target
/** @deprecated New compactions have no separate history artefact. */
export const PLAYER_ONE_COMPACTION_HISTORY_TARGET_CHARS = PLAYER_ONE_COMPACTION_HISTORY_TARGET_TOKENS * 4;
/** @deprecated Read compatibility only; canonical output is the checkpoint alone. */
export const PLAYER_ONE_COMPACTION_HISTORY_TAG = "player-one-compaction-history";
// Compatibility alias. This is a soft target, not a validation or persistence limit.
export const PLAYER_ONE_COMPACTION_CHECKPOINT_MAX_CHARS = PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_CHARS;
export const PLAYER_ONE_COMPACTION_ADDITIONAL_INSTRUCTIONS_LABEL =
  "Additional compaction instructions (subordinate to the platform summary and output contracts; each JSON string is one instruction block):";

export const PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS = [
  "## Goal",
  "## Progress",
  "## Decisions",
  "## Constraints/Rules",
  "## Pending user asks",
  "## Next steps",
  "## Critical context",
  "## Exact identifiers",
] as const;

export type PlayerOneCompactionPromptVariant = "initial" | "update" | "split_turn";

export type CompactionCoveredRange = {
  firstEntryId: string;
  lastEntryId: string;
  firstTurnNo?: number;
  lastTurnNo?: number;
  fromTs: number;
  toTs: number;
};

export type ProvisionalCompactionEntryMarker = {
  entryId: string;
  turnNo?: number;
  timestamp: string;
  nonce: string;
};

export type CompactionReportCitation = {
  fromEntryId: string;
  toEntryId: string;
};

export type DecodedCompactionArtifact = { ok: true; text: string } | { ok: false; reason: "truncated" | "no_heading" };

export type CheckpointStructureValidation = {
  ok: boolean;
  safeToDiscard: boolean;
  reasons: string[];
  sections: Partial<Record<(typeof PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS)[number], string>>;
};

export type CompactionReportValidation =
  | {
      ok: true;
      report: string;
      citations: CompactionReportCitation[];
      markerIds: string[];
    }
  | {
      ok: false;
      reasons: string[];
      citations: CompactionReportCitation[];
      markerIds: string[];
    };

/** @deprecated New compactions validate one native summary and do not salvage a second artefact. */
export type CompactionReportSalvage = {
  report: string;
  citations: CompactionReportCitation[];
  markerIds: string[];
  validItemCount: number;
  rejectedItemCount: number;
  reasons: string[];
};

const CHECKPOINT_INSTRUCTIONS_ASSET: CompactionPromptAssetFilename = "checkpoint-instructions.md";
const SUMMARY_FOCUS_ASSET: CompactionPromptAssetFilename = "summary-focus.md";

const PROMPT_VARIANT_ASSETS: Record<PlayerOneCompactionPromptVariant, CompactionPromptAssetFilename> = {
  initial: "variant-initial.md",
  update: "variant-update.md",
  split_turn: "variant-split-turn.md",
};

/** The operator-owned summary focus applied when config supplies none. */
export function readDefaultCompactionSummaryInstructions(): string {
  return readCompactionPromptAsset(SUMMARY_FOCUS_ASSET);
}

const PLACEHOLDER_SECTION_VALUES = new Set([
  "",
  "-",
  "none",
  "none.",
  "none captured",
  "none captured.",
  "n/a",
  "not applicable",
  "no progress",
  "no progress.",
  "no next steps",
  "no next steps.",
  "nothing",
  "unknown",
]);

export const PROVISIONAL_PLAYER_ONE_ENTRY_MARKER_PATTERN = String.raw`<player-one-entry entryId="([^"\r\n]{1,256})"(?: turnNo="(\d{1,12})")? timestamp="(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))" nonce="([^"\r\n]{1,128})"\s*/>`;

function normalizeBody(value: string | undefined, fallback = "none"): string {
  const normalized = value?.trim();
  return normalized ? normalized : fallback;
}

function escapeMarkerAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function unescapeMarkerAttribute(value: string): string {
  return value.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

function normalizeMarkerTimestamp(value: string | number): string {
  const timestamp = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    throw new Error("Compaction marker timestamp must be a valid ISO timestamp.");
  }
  return new Date(timestamp).toISOString();
}

function validateMarkerText(value: string, label: string, maxLength: number): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength || /[\r\n]/u.test(normalized)) {
    throw new Error(`Compaction marker ${label} is invalid.`);
  }
  return normalized;
}

export function renderCanonicalCompactionSystemInstruction(params: {
  variant: PlayerOneCompactionPromptVariant;
  reportInstructions?: string;
  additionalInstructions?: readonly string[];
  targetTokens?: number;
}): string {
  const summaryFocus = normalizeBody(params.reportInstructions, readCompactionPromptAsset(SUMMARY_FOCUS_ASSET));
  const targetTokens =
    typeof params.targetTokens === "number" && Number.isFinite(params.targetTokens) && params.targetTokens >= 1
      ? Math.floor(params.targetTokens)
      : PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_TOKENS; // secret-scan-ok -- token target

  const additionalInstructions = (params.additionalInstructions ?? [])
    .map((instruction) => instruction.trim())
    .filter(Boolean);

  return renderPromptTemplate({
    template: readCompactionPromptAsset(CHECKPOINT_INSTRUCTIONS_ASSET),
    label: CHECKPOINT_INSTRUCTIONS_ASSET,
    values: {
      // Injected rather than typed into the asset: each of these is also read by
      // a validator, a transport detector or the policy, so a hand-edit in the
      // file would silently disagree with the code that checks the response.
      PURPOSE_MARKER: PLAYER_ONE_COMPACTION_PURPOSE_MARKER,
      CHECKPOINT_HEADINGS: PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS.join("\n"),
      CHECKPOINT_TARGET_TOKENS: targetTokens.toLocaleString("en-US"), // secret-scan-ok -- token target
      // Editable prose, supplied from its own asset or from operator config.
      VARIANT_INSTRUCTION: readCompactionPromptAsset(PROMPT_VARIANT_ASSETS[params.variant]),
      SUMMARY_FOCUS: summaryFocus,
      ADDITIONAL_INSTRUCTIONS:
        additionalInstructions.length > 0
          ? `${PLAYER_ONE_COMPACTION_ADDITIONAL_INSTRUCTIONS_LABEL}\n${JSON.stringify(additionalInstructions)}`
          : "",
    },
  });
}

export function renderPlayerOneCompactionRequestEnvelope(params: {
  previousSummary?: string;
  serializedConversation: string;
  continuityHints?: string;
}): string {
  return [
    PLAYER_ONE_COMPACTION_REQUEST_OPEN_TAG,
    "<previous-summary>",
    normalizeBody(params.previousSummary),
    "</previous-summary>",
    "<conversation>",
    params.serializedConversation,
    "</conversation>",
    "<continuity-hints>",
    normalizeBody(params.continuityHints),
    "</continuity-hints>",
    "</player-one-compaction-request>",
  ].join("\n");
}

/**
 * Derive the short per-operation nonce the markers carry.
 *
 * The full operation id ("runId:diagId", ~57 chars) was the fattest attribute
 * on every marker -- pure envelope, repeated once per citation seam. The nonce
 * only has to be unpredictable WITHIN one compaction request, so pasted
 * content cannot pre-carry a valid marker: eight hex chars of FNV-1a over the
 * operation id keeps that property at a seventh of the cost. Renderer and
 * verifier must both receive THIS value, never the raw operation id.
 */
export function shortCompactionMarkerNonce(operationId: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < operationId.length; index += 1) {
    hash ^= operationId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function renderProvisionalCompactionEntryMarker(params: {
  entryId: string;
  turnNo?: number;
  timestamp: string | number;
  nonce: string;
}): string {
  const entryId = escapeMarkerAttribute(validateMarkerText(params.entryId, "entryId", 256));
  const nonce = escapeMarkerAttribute(validateMarkerText(params.nonce, "nonce", 128));
  const timestamp = normalizeMarkerTimestamp(params.timestamp);
  const turnNo =
    typeof params.turnNo === "number" && Number.isSafeInteger(params.turnNo) && params.turnNo > 0
      ? ` turnNo="${params.turnNo}"`
      : "";
  return `<player-one-entry entryId="${entryId}"${turnNo} timestamp="${timestamp}" nonce="${nonce}"/>`;
}

export function parseProvisionalCompactionEntryMarkers(
  source: string,
  options?: { expectedNonce?: string },
): ProvisionalCompactionEntryMarker[] {
  const pattern = new RegExp(PROVISIONAL_PLAYER_ONE_ENTRY_MARKER_PATTERN, "g");
  const markers: ProvisionalCompactionEntryMarker[] = [];
  for (const match of source.matchAll(pattern)) {
    const entryId = match[1] ? unescapeMarkerAttribute(match[1]) : "";
    const turnNo = match[2] ? Number.parseInt(match[2], 10) : undefined;
    const timestamp = match[3] ?? "";
    const nonce = match[4] ? unescapeMarkerAttribute(match[4]) : "";
    if (
      !entryId ||
      !nonce ||
      !Number.isFinite(Date.parse(timestamp)) ||
      (options?.expectedNonce !== undefined && nonce !== options.expectedNonce)
    ) {
      continue;
    }
    markers.push({
      entryId,
      ...(turnNo === undefined ? {} : { turnNo }),
      timestamp,
      nonce,
    });
  }
  return markers;
}

export function prefixCompactionMarkerToMessage(message: AgentMessage, marker: string): AgentMessage {
  const content = (message as { content?: unknown }).content;
  const cloned = { ...message } as Record<string, unknown>;
  if (typeof content === "string") {
    cloned.content = `${marker}\n${content}`;
  } else if (Array.isArray(content)) {
    cloned.content = [{ type: "text", text: marker }, ...content];
  } else {
    cloned.content = marker;
  }
  return cloned as unknown as AgentMessage;
}

/**
 * Read the checkpoint out of a compactor reply. The reply IS the checkpoint:
 * there is no wrapper to find.
 *
 * There used to be one, `<player-one-checkpoint>`, left over from the
 * two-output design retired on 2026-08-04, and a reply without it failed as
 * `checkpoint_decode_missing`. Live on 2026-10-30 that discarded a 9,587-token
 * Opus 5.5 reply to a 686k-token thread, and the operator removed the wrapper
 * that day, overruling the 2026-08-05 decoder boundary. Its jobs went to
 * better evidence:
 *
 * - A cut reply is the provider's stop reason (`truncated`), not a missing
 *   closing tag. A cut checkpoint is worth nothing (operator decision
 *   2026-08-22).
 * - A reply is a checkpoint, and not the model carrying on the conversation,
 *   when it carries at least one of the contract's headings. The prompt
 *   requires them unchanged in every language, so this reads structure, not
 *   English.
 *
 * Chatter around the summary ("Here's the summary:") is kept rather than
 * fatal, as it has been since 2026-08-04.
 */
export function decodePlayerOneCompactionResponse(
  source: string,
  options: { truncated?: boolean } = {},
): DecodedCompactionArtifact {
  if (options.truncated === true) {
    return { ok: false, reason: "truncated" };
  }
  const text = source.trim();
  const headings: readonly string[] = PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS;
  return text.split(/\r?\n/u).some((line) => headings.includes(line.trim()))
    ? { ok: true, text }
    : { ok: false, reason: "no_heading" };
}

function checkpointSections(
  checkpoint: string,
): Partial<Record<(typeof PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS)[number], string>> {
  const lines = checkpoint.split(/\r?\n/u);
  const sections: Partial<Record<(typeof PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS)[number], string>> = {};
  for (let index = 0; index < PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS.length; index += 1) {
    const heading = PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS[index];
    const start = lines.findIndex((line) => line.trim() === heading);
    if (start < 0) {
      continue;
    }
    const nextHeading = PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS[index + 1];
    const end = nextHeading
      ? lines.findIndex((line, lineIndex) => lineIndex > start && line.trim() === nextHeading)
      : lines.length;
    sections[heading] = lines
      .slice(start + 1, end < 0 ? lines.length : end)
      .join("\n")
      .trim();
  }
  return sections;
}

function hasMeaningfulSectionContent(value: string | undefined): boolean {
  return (value ?? "")
    .split(/\r?\n/u)
    .map((line) =>
      line
        .trim()
        .toLocaleLowerCase()
        .replace(/^(?:[-*+]|\d+[.)])\s*/u, ""),
    )
    .filter(Boolean)
    .some((line) => !PLACEHOLDER_SECTION_VALUES.has(line));
}

/**
 * Structure reasons that still refuse a checkpoint.
 *
 * Operator decision 2026-08-05: we do not structure-test the summary. Headings,
 * their order, duplicates and placeholder sections are shape preferences, and
 * enforcing them throws away good work -- live that day, Haiku returned a
 * perfectly usable 7,423-character summary that was discarded for omitting four
 * headings, cancelling a compaction the session needed.
 *
 * What survives is not typography. An EMPTY checkpoint would have us delete
 * history in exchange for nothing, and leaked locator markers or operation
 * nonces are internal metadata escaping into durable content. Both are safety,
 * so both still refuse. Everything else is recorded and passed.
 */
const FATAL_CHECKPOINT_STRUCTURE_REASONS = new Set([
  "empty_checkpoint",
  "contains_locator_marker",
  "contains_operation_nonce",
]);

export function isFatalCheckpointStructureReason(reason: string): boolean {
  return FATAL_CHECKPOINT_STRUCTURE_REASONS.has(reason);
}

export function validateCheckpointStructure(
  checkpoint: string,
  options?: { expectedNonce?: string },
): CheckpointStructureValidation {
  const reasons: string[] = [];
  if (!checkpoint.trim()) {
    reasons.push("empty_checkpoint");
  }
  const lines = checkpoint.split(/\r?\n/u).map((line) => line.trim());
  if (lines.find((line) => line) !== PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS[0]) {
    reasons.push("checkpoint_must_start_with_goal");
  }
  const canonicalHeadings = new Set<string>(PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS);
  if (lines.some((line) => /^##\s+/u.test(line) && !canonicalHeadings.has(line))) {
    reasons.push("noncanonical_level_two_heading");
  }
  if (checkpoint.includes("<player-one-entry")) {
    reasons.push("contains_locator_marker");
  }
  if (options?.expectedNonce && checkpoint.includes(options.expectedNonce)) {
    reasons.push("contains_operation_nonce");
  }
  let cursor = 0;
  for (const heading of PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS) {
    const headingIndexes = lines.flatMap((line, lineIndex) => (line === heading ? [lineIndex] : []));
    if (headingIndexes.length === 0) {
      reasons.push(`missing_section:${heading}`);
    } else if (headingIndexes.length > 1) {
      reasons.push(`duplicate_section:${heading}`);
    } else {
      const [index] = headingIndexes;
      if (index === undefined || index < cursor) {
        reasons.push(`section_out_of_order:${heading}`);
      } else {
        cursor = index + 1;
      }
    }
  }
  const sections = checkpointSections(checkpoint);
  const hasSafeProgress = hasMeaningfulSectionContent(sections["## Progress"]);
  const hasSafeNextSteps = hasMeaningfulSectionContent(sections["## Next steps"]);
  if (!hasSafeProgress && !hasSafeNextSteps) {
    reasons.push("progress_and_next_steps_placeholder");
  }
  return {
    ok: reasons.length === 0,
    safeToDiscard: reasons.length === 0,
    reasons,
    sections,
  };
}

export function sanitizeCheckpointLocatorMetadata(checkpoint: string, expectedNonce: string): string {
  const withoutMarkers = checkpoint.replace(new RegExp(PROVISIONAL_PLAYER_ONE_ENTRY_MARKER_PATTERN, "gu"), "");
  return expectedNonce ? withoutMarkers.replaceAll(expectedNonce, "") : withoutMarkers;
}

function parseCompactionReportCitationObjects(report: string): {
  citations: CompactionReportCitation[];
  reasons: string[];
} {
  const citations: CompactionReportCitation[] = [];
  const reasons: string[] = [];
  const unmatched = report.split("");
  for (const match of report.matchAll(/\{[^{}\r\n]{1,1000}\}/gu)) {
    const candidate = match[0];
    const resemblesCitation = candidate.includes("fromEntryId") || candidate.includes("toEntryId");
    if (!resemblesCitation) {
      continue;
    }
    const start = match.index;
    if (start !== undefined) {
      unmatched.fill(" ", start, start + candidate.length);
    }
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        reasons.push("invalid_citation_shape");
        continue;
      }
      const value = parsed as Record<string, unknown>;
      const keys = Object.keys(value).toSorted();
      if (
        keys.length !== 2 ||
        keys[0] !== "fromEntryId" ||
        keys[1] !== "toEntryId" ||
        typeof value.fromEntryId !== "string" ||
        typeof value.toEntryId !== "string" ||
        !value.fromEntryId.trim() ||
        !value.toEntryId.trim()
      ) {
        reasons.push("invalid_citation_shape");
        continue;
      }
      citations.push({ fromEntryId: value.fromEntryId, toEntryId: value.toEntryId });
    } catch {
      reasons.push("malformed_citation");
    }
  }
  const residual = unmatched.join("");
  if (residual.includes("fromEntryId") || residual.includes("toEntryId")) {
    reasons.push("malformed_citation");
  }
  return { citations, reasons };
}

function extractCompactionReportItems(report: string): {
  items: string[];
  invalidLineCount: number;
} {
  const items: string[] = [];
  let invalidLineCount = 0;
  for (const line of report.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if ((PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS as readonly string[]).includes(trimmed)) {
      continue;
    }
    if (/^(?:[-*+]|\d+[.)])\s+/u.test(trimmed)) {
      items.push(trimmed);
      continue;
    }

    // Some providers wrap a correctly formed citation onto the physical line
    // after its list item. Treat that harmless presentation difference as part
    // of the preceding item, while continuing to reject free-standing prose.
    const citationOnly = trimmed.replace(/^(?:citation|source)\s*:\s*/iu, "");
    const parsedCitation = parseCompactionReportCitationObjects(citationOnly);
    const previousIndex = items.length - 1;
    if (
      previousIndex >= 0 &&
      /^\{[^{}\r\n]{1,1000}\}$/u.test(citationOnly) &&
      parsedCitation.reasons.length === 0 &&
      parsedCitation.citations.length === 1 &&
      parseCompactionReportCitationObjects(items[previousIndex] ?? "").citations.length === 0
    ) {
      items[previousIndex] = `${items[previousIndex]} ${citationOnly}`;
      continue;
    }
    invalidLineCount += 1;
  }
  return { items, invalidLineCount };
}

function collectCompactionCitationRangeReasons(params: {
  citation: CompactionReportCitation;
  markerIndex: ReadonlyMap<string, number>;
  coveredStart: number | undefined;
  coveredEnd: number | undefined;
}): string[] {
  const reasons: string[] = [];
  const fromIndex = params.markerIndex.get(params.citation.fromEntryId);
  const toIndex = params.markerIndex.get(params.citation.toEntryId);
  if (fromIndex === undefined || toIndex === undefined) {
    reasons.push(`unknown_citation:${params.citation.fromEntryId}:${params.citation.toEntryId}`);
    return reasons;
  }
  if (fromIndex > toIndex) {
    reasons.push("citation_range_reversed");
  }
  if (
    params.coveredStart !== undefined &&
    params.coveredEnd !== undefined &&
    (fromIndex < params.coveredStart || toIndex > params.coveredEnd)
  ) {
    reasons.push("citation_outside_covered_range");
  }
  return reasons;
}

export function extractCompactionReportCitations(report: string): CompactionReportCitation[] {
  return parseCompactionReportCitationObjects(report).citations;
}

export function validateCompactionReport(params: {
  report: string;
  serializedConversation: string;
  expectedNonce: string;
  coveredRange: CompactionCoveredRange;
  allowedInheritedCitations?: readonly CompactionReportCitation[];
  requireCurrentCitation?: boolean;
}): CompactionReportValidation {
  const reasons: string[] = [];
  if (!params.report.trim()) {
    reasons.push("empty_report");
  }
  const markers = parseProvisionalCompactionEntryMarkers(params.serializedConversation, {
    expectedNonce: params.expectedNonce,
  });
  const markerIds = [...new Set(markers.map((marker) => marker.entryId))];
  const markerIndex = new Map(markerIds.map((entryId, index) => [entryId, index]));
  const parsedCitations = parseCompactionReportCitationObjects(params.report);
  const citations = parsedCitations.citations;
  reasons.push(...parsedCitations.reasons);
  // Traceability, not typography.
  //
  // The only thing that actually matters is that claims can be traced back to
  // the messages we are about to delete. A checkpoint with no citations is
  // untraceable and is still rejected. Everything below that bar is a shape
  // preference, and enforcing it throws away good work: on 2026-08-05 a
  // correct, well-cited 3,928-character summary was discarded solely because
  // some citations sat on prose paragraphs under "## Goal" and "## Progress"
  // rather than on bullet lines. The compactor is asked to do its best; if it
  // cites where citing makes sense, that is the contract met.
  //
  // Shape problems are recorded as diagnostics so drift stays visible, but they
  // no longer cancel a compaction and strand the session.
  if (citations.length === 0) {
    reasons.push("missing_citations");
  }
  const reportItems = extractCompactionReportItems(params.report);
  if (reportItems.items.length === 0 && citations.length === 0) {
    reasons.push("missing_report_items");
  }
  const coveredStart = markerIndex.get(params.coveredRange.firstEntryId);
  const coveredEnd = markerIndex.get(params.coveredRange.lastEntryId);
  if (coveredStart === undefined || coveredEnd === undefined || coveredStart > coveredEnd) {
    reasons.push("covered_range_not_serialized");
  }
  const inheritedCitations = new Set(
    (params.allowedInheritedCitations ?? []).map((citation) => `${citation.fromEntryId}\u0000${citation.toEntryId}`),
  );
  let currentCitationCount = 0;
  for (const citation of citations) {
    const citationKey = `${citation.fromEntryId}\u0000${citation.toEntryId}`;
    const fromIndex = markerIndex.get(citation.fromEntryId);
    const toIndex = markerIndex.get(citation.toEntryId);
    if (fromIndex === undefined || toIndex === undefined) {
      if (!inheritedCitations.has(citationKey)) {
        reasons.push(`unknown_citation:${citation.fromEntryId}:${citation.toEntryId}`);
      }
      continue;
    }
    currentCitationCount += 1;
    reasons.push(
      ...collectCompactionCitationRangeReasons({
        citation,
        markerIndex,
        coveredStart,
        coveredEnd,
      }),
    );
  }
  if (params.requireCurrentCitation !== false && currentCitationCount === 0) {
    reasons.push("missing_current_citation");
  }
  const uniqueReasons = [...new Set(reasons)];
  return uniqueReasons.length === 0
    ? { ok: true, report: params.report.trim(), citations, markerIds }
    : { ok: false, reasons: uniqueReasons, citations, markerIds };
}

export function salvageCompactionReport(params: {
  report: string;
  serializedConversation: string;
  expectedNonce: string;
  coveredRange: CompactionCoveredRange;
}): CompactionReportSalvage {
  const markers = parseProvisionalCompactionEntryMarkers(params.serializedConversation, {
    expectedNonce: params.expectedNonce,
  });
  const markerIds = [...new Set(markers.map((marker) => marker.entryId))];
  const markerIndex = new Map(markerIds.map((entryId, index) => [entryId, index]));
  const coveredStart = markerIndex.get(params.coveredRange.firstEntryId);
  const coveredEnd = markerIndex.get(params.coveredRange.lastEntryId);
  const reportItems = extractCompactionReportItems(params.report);
  const acceptedItems: string[] = [];
  const acceptedCitations: CompactionReportCitation[] = [];
  const reasons: string[] = [];
  if (!params.report.trim()) {
    reasons.push("empty_report");
  }
  if (reportItems.invalidLineCount > 0) {
    reasons.push("invalid_report_item_format");
  }
  const coveredRangeIsValid = coveredStart !== undefined && coveredEnd !== undefined && coveredStart <= coveredEnd;
  if (!coveredRangeIsValid) {
    reasons.push("covered_range_not_serialized");
  }

  for (const item of reportItems.items) {
    const parsed = parseCompactionReportCitationObjects(item);
    const itemReasons = [...parsed.reasons];
    if (parsed.citations.length === 0) {
      itemReasons.push("uncited_report_item");
    }
    if (!coveredRangeIsValid) {
      itemReasons.push("covered_range_not_serialized");
    } else {
      for (const citation of parsed.citations) {
        itemReasons.push(
          ...collectCompactionCitationRangeReasons({
            citation,
            markerIndex,
            coveredStart,
            coveredEnd,
          }),
        );
      }
    }
    if (itemReasons.length > 0) {
      reasons.push(...itemReasons);
      continue;
    }
    acceptedItems.push(item);
    acceptedCitations.push(...parsed.citations);
  }

  return {
    report: acceptedItems.join("\n"),
    citations: acceptedCitations,
    markerIds,
    validItemCount: acceptedItems.length,
    rejectedItemCount: reportItems.items.length - acceptedItems.length + reportItems.invalidLineCount,
    reasons: [...new Set(reasons)],
  };
}
