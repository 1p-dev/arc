/**
 * Ranked context_search, step one: turn the fan-out's structured hits into the
 * candidates a ranker reads (private-repo/1p/plans/context-search-ranking/, "Candidate text
 * per kind").
 *
 * Built from the source seam's hits and their `rank` facts, never from the
 * formatted text raw mode prints. One builder per kind, which drops what the
 * ranker cannot judge (a file with no matched text, a chat that matched only on
 * its title). The merge of duplicates (one skill found three ways, one file
 * found by Fold and by full-text search) and the budget that fills a fixed
 * number of places round-robin across sources are the seam's
 * (`sources/merge.ts`).
 *
 * Everything here is pure: the orchestrator resolves the Fold and workspace
 * roots (I/O) and hands them in.
 */

import path from "node:path";
import { SKILL_DESCRIPTION_MAX_CHARS } from "../agents/skills/skill-description-limit.js";
import { LEGACY_FOLD_TAG_PREFIX, legacyFoldTag } from "../canon/memory-space-ref-legacy.js";
import { isSamePath } from "../canon/paths.js";
import { truncateForModel } from "../infra/truncate-for-model.js";
import { toChatReference } from "../sessions/chat-reference.js";
import { chatRowSpeaker } from "../sessions/chat-row-speaker.js";
import { chatFenceSender, fenceChatTextInline } from "../sessions/public-chat.js";
import { isA2aSessionKeyShape, isCronSessionKey, isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { SYSTEM_EVENT_TEXT_PREFIX } from "../sessions/system-entry.js";
import { FORGE_TEMPLATES_MIN_SCORE, firstSentence, type UnifiedResult } from "./context-search-shared.js";
import type { SourceBucket, SourceHit } from "./sources/types.js";

// ---------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------

export const CANDIDATE_KINDS = [
  "skill",
  "tool",
  "toolset",
  "template",
  "agent",
  "flow",
  "trigger",
  "memory",
  "chat",
  "job",
  "task",
  "commit",
  "file",
  "note",
] as const;
export type CandidateKind = (typeof CANDIDATE_KINDS)[number];

export type Candidate = {
  kind: CandidateKind;
  /** Exactly what the next call takes: a skill or tool name, a chat reference,
   *  `job:<id>`, a path with its lines. */
  id: string;
  /** One line for the calling agent. */
  label: string;
  /** What the ranker reads: markup removed, long parts clipped. */
  text: string;
  /** The strand that found it (`skills`, `fts5`, `fold:<slug>` ...). */
  source: string;
  /** Every strand that found it, once duplicates are merged. */
  sources: string[];
  /** Which queue of the round-robin budget it waits in. Toolsets ride the
   *  tools strand but are their own source here, as they are in raw mode. */
  budgetSource: string;
  /** The budget's bucket that queue waits in, as its source declared it
   *  (`SearchSource.bucket`). None: it competes for spare places only. */
  bucket?: SourceBucket;
  /** Identity for merging: a skill's name, an absolute file in Fold's path
   *  space, an agent's id. */
  skillName?: string;
  fileKey?: string;
  agentId?: string;
  /** Fold hits: the slug the roots footer keys on. */
  foldSlug?: string;
  /** What the thing is called, for the name rule of the budget
   *  (`prioritiseNameMatches`): a title, a file and its folder, an id. */
  names?: string[];
  /** A Fold file with no copy on this host: it opens with the read action. */
  foldOnly?: boolean;
  /** A Fold hit's file relative to its source's root, and its lines (`12-40`),
   *  from which a memory space's file ref is written (`space-ref-ids.ts`). */
  refPath?: { path: string; lines?: string };
  /** The source's own relevance score (Fold's), for the memory bucket. */
  retrievalScore?: number;
  /** Chats: the matched text, to merge one message copied to several chats. */
  contentKey?: string;
  /** Set by `prioritiseNameMatches` when the name carries every search word. */
  nameMatch?: boolean;
  /** Found by a source the call named in `sources`: it takes the budget
   *  before the rest (`fillBucketBudget`) and is shown before the rest of
   *  the rows the ranker kept (`selectShown`). */
  named?: true;
  /** Chats: its text is a visitor's, an external sender's or a public chat's,
   *  so its label and the ranker's text are fenced as untrusted. */
  untrusted?: boolean;
  /** When untrusted: the label as it reads with no fence round it, for a list
   *  that fences all its such rows once (`rankedRowLines`). */
  bareLabel?: string;
  /** The caller named it (`hasExactName`, #868), or the search's `query` or
   *  `keywords` appears in it as a phrase (`hasExactPhrase`, #855): shown
   *  whatever the ranker scores it. */
  exact?: "name" | "phrase";
  /** What inlining or attaching it would cost, in bytes, when the source
   *  knows (search/hydrate/plan.ts). Absent means unknown until fetched. */
  sizeBytes?: number;
};

/** A hit that never became a candidate, for the drop log. */
export type UnjudgeableHit = { kind: CandidateKind; id: string; source: string };

export type CandidateRoots = {
  /** Fold slug -> the root its relative file paths hang off (Fold's path space). */
  foldRoots: ReadonlyMap<string, string>;
  /** Workspace id -> its local root, for the ones that resolve. */
  workspaceRoots: ReadonlyMap<string, string>;
  /** Workspace id -> the lines the search indexer writes above each of its
   *  files' text after the file's path: the workspace's name, slug and
   *  description. */
  workspaceHeaders?: ReadonlyMap<string, readonly string[]>;
  /** Local Memory Space system roots: a scaffold file directly in one is the
   *  platform's own, never an answer. */
  memorySpaceRoots?: readonly string[];
  /** Fold slugs that are Memory Spaces: their hits are memory notes. */
  memorySpaceSlugs?: ReadonlySet<string>;
  /** A path Fold answered with, as a local path, or undefined when this host
   *  has no copy (`fromFoldPath`). Used for an absolute Fold file path. */
  localiseFoldPath?: (foldPath: string) => string | undefined;
  /** Fold slug -> `<owner>/<repo>@<branch>` for a GitHub or GitLab source. */
  foldRepos?: ReadonlyMap<string, string>;
  /** Fold slug -> source display name (Memory Space title or Fold source name), for judge text when no repo is set. */
  foldSourceNames?: ReadonlyMap<string, string>;
};

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

/** Longest part of any one candidate's text, before the whole is judged. */
export const CANDIDATE_TEXT_LIMITS = {
  /** Skills send their whole description: the skill's one text about itself,
   *  whose limit this is (`skill-description-limit.ts`), so nothing is cut. */
  skillDescription: SKILL_DESCRIPTION_MAX_CHARS,
  toolDescription: 400,
  summary: 400,
  matchedText: 400,
  chatMessage: 300,
  label: 100,
} as const;

const INJECTED_METADATA_BLOCK = /^[^\n]*\(untrusted metadata\):\s*```[\w-]*\s*[\s\S]*?```[ \t]*\n?/gim;
const LOCATOR_FIELD = /\b(?:aroundEntry|entryId|entryTs|seq|turnNo|lineage)=\S+/g;
const LOCATOR_BRACKET = /\[(?:message_id|msg_id|entry_id|entryId|message id)\s*[:=][^\]]*\]/gi;

/**
 * Text as the ranker should read it: no `<mark>` highlights, no HTML comments,
 * no `<chat-attachments>` JSON, no transcript locator fields, whitespace
 * collapsed. The index's own `...` elisions stay, because they are true.
 */
export function cleanCandidateText(text: string | undefined): string {
  if (!text) {
    return "";
  }
  return (
    text
      // Highlights first: the index can mark a word inside a manifest.
      .replace(/<\/?mark>/g, "")
      // A manifest, including one the index's snippet cut short (no closing
      // tag) or cut open (a closing tag with its opening outside the snippet).
      .replace(/<chat-attachments>[\s\S]*?(?:<\/chat-attachments>|$)/gi, " ")
      .replace(/^[\s\S]*?<\/chat-attachments>/i, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(INJECTED_METADATA_BLOCK, " ")
      .replace(LOCATOR_BRACKET, " ")
      .replace(LOCATOR_FIELD, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

function clip(text: string, limit: number, what: string): string {
  return truncateForModel(text, limit, { what });
}

/**
 * One line of at most a hundred characters, for the calling agent, cut at a
 * word with a bare "…".
 *
 * Deliberately not through truncateForModel: a label is a pointer to an item
 * the agent opens by its identifier, not text it acts on, and the result's
 * header says once that labels are shortened (RANKED_LABELS_NOTE). That keeps
 * the "if you cut it, say you cut it" rule once per result instead of once per
 * row: truncateForModel's sentence cost about sixty characters on nearly every
 * row of a live result (mai, 2026-09-24). The ranker's text still goes through
 * truncateForModel, because the ranker judges what it reads.
 */
export function candidateLabel(text: string, limit: number = CANDIDATE_TEXT_LIMITS.label): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= limit) {
    return line;
  }
  const cut = line.slice(0, limit - 1);
  const space = cut.lastIndexOf(" ");
  const head = space >= limit / 2 ? cut.slice(0, space) : cut;
  return `${head.replace(/[\s,;:–-]+$/, "")}…`;
}

/** How much text a label keeps before the first match. */
const LABEL_LEAD = 40;

/**
 * The index's snippet from shortly before its first highlighted match, so a
 * label shows the match rather than the indexed document's header (a
 * workspace's name, slug and description open every file's body).
 */
export function textFromFirstMatch(raw: string): string {
  const first = raw.indexOf("<mark>");
  if (first <= LABEL_LEAD) {
    return cleanCandidateText(raw);
  }
  let start = first - LABEL_LEAD;
  const boundary = raw.slice(start, first).search(/\s/);
  if (boundary !== -1) {
    start += boundary + 1;
  }
  return `…${cleanCandidateText(raw.slice(start))}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `26 Jul 2026` from an ISO date or an epoch (seconds or milliseconds). */
export function formatCandidateDate(iso?: string, epoch?: number): string {
  let ms = Number.NaN;
  if (iso) {
    ms = Date.parse(iso);
  }
  if (Number.isNaN(ms) && typeof epoch === "number" && Number.isFinite(epoch)) {
    ms = epoch > 1e12 ? epoch : epoch * 1000;
  }
  if (Number.isNaN(ms)) {
    return "";
  }
  const date = new Date(ms);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

function hasHighlight(text: string | undefined): boolean {
  return !!text && /<mark>/.test(text);
}

function sourceOf(result: UnifiedResult): string {
  return result.provider.split("+", 1)[0] ?? result.provider;
}

function sourcesOf(result: UnifiedResult): string[] {
  return [...new Set(result.provider.split("+").filter(Boolean))];
}

function foldSlugOf(source: string): string | undefined {
  return source.startsWith(LEGACY_FOLD_TAG_PREFIX) ? source.slice(LEGACY_FOLD_TAG_PREFIX.length) : undefined;
}

function joinRoot(root: string | undefined, file: string): string | undefined {
  if (!file) {
    return undefined;
  }
  if (file.startsWith("/")) {
    return path.posix.normalize(file);
  }
  return root ? path.posix.join(root, file) : undefined;
}

// ---------------------------------------------------------------------------
// Builders, one per kind
// ---------------------------------------------------------------------------

type Built = { candidate: Candidate } | { unjudgeable: UnjudgeableHit } | null;

/** A file's own name and the folder it sits in: `projects/local-one.md`. */
function pathTail(path: string): string {
  return path.split("/").filter(Boolean).slice(-2).join("/");
}

function namesOf(...values: Array<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim() ?? "").filter(Boolean))];
}

/**
 * What a candidate is called: a file's title and its final path segments
 * (never the whole path, whose folders would match everything under them), a
 * job's or task's title, an agent's or template's id and names, and otherwise
 * the name the next call takes.
 */
function namesFor(result: UnifiedResult, kind: CandidateKind, id: string): string[] {
  const rank = result.rank ?? {};
  switch (kind) {
    case "file":
    case "memory":
    case "commit":
    case "note": {
      const path = result.filePath ?? rank.workspacePath;
      return namesOf(rank.title, path ? pathTail(path) : undefined);
    }
    case "job":
    case "task":
      return namesOf(rank.title);
    case "agent":
    case "template":
      return namesOf(rank.name, rank.displayName, rank.title);
    default:
      return namesOf(rank.name ?? id);
  }
}

function candidate(
  result: SourceHit,
  fields: Omit<Candidate, "source" | "sources" | "budgetSource" | "bucket">,
): Candidate {
  const source = sourceOf(result);
  return {
    names: namesFor(result, fields.kind, fields.id),
    ...(result.score != null ? { retrievalScore: result.score } : {}),
    ...fields,
    source,
    sources: sourcesOf(result),
    budgetSource: fields.kind === "toolset" ? "toolsets" : source,
    ...(result.bucket ? { bucket: result.bucket } : {}),
  };
}

function unjudgeable(result: UnifiedResult, kind: CandidateKind, id: string): Built {
  return { unjudgeable: { kind, id, source: sourceOf(result) } };
}

/** What inlining or attaching the hit costs in bytes, when its source knew. */
function sizeOf(result: UnifiedResult): { sizeBytes?: number } {
  const size = result.rank?.sizeBytes;
  return typeof size === "number" && Number.isFinite(size) && size >= 0 ? { sizeBytes: size } : {};
}

/**
 * What the judge reads about a tool: the summary written for it, and the
 * description until the tool has one. The label stays the description's first
 * sentence (the calling agent's line), falling back to the summary's. A skill
 * has one text, its description, which is both.
 */
function judgedText(result: UnifiedResult, description: string): { body: string; labelSource: string } {
  const summary = cleanCandidateText(result.rank?.summary);
  return { body: summary || description, labelSource: description || summary };
}

function buildSkill(result: UnifiedResult): Built {
  const name = result.rank?.name ?? result.path;
  const description = cleanCandidateText(result.rank?.description ?? result.snippet);
  if (!description) {
    return unjudgeable(result, "skill", name);
  }
  return {
    candidate: candidate(result, {
      kind: "skill",
      id: name,
      label: candidateLabel(firstSentence(description)),
      text: `${name}: ${clip(description, CANDIDATE_TEXT_LIMITS.skillDescription, "description")}`,
      skillName: name,
      ...sizeOf(result),
    }),
  };
}

/** The tool the search runs as: never a result of itself (it scored 0.87 as
 *  a tool for a model-catalogue search on mai, 2026-09-24). */
const SELF_TOOL_NAME = "context_search";

function buildTool(result: UnifiedResult): Built {
  const name = result.rank?.name ?? result.path;
  if (name === SELF_TOOL_NAME) {
    return null;
  }
  const description = cleanCandidateText(result.rank?.description ?? result.snippet);
  const { body, labelSource } = judgedText(result, description);
  if (!body) {
    return unjudgeable(result, "tool", name);
  }
  return {
    candidate: candidate(result, {
      kind: "tool",
      id: name,
      label: candidateLabel(firstSentence(labelSource)),
      text: `${name}: ${clip(body, CANDIDATE_TEXT_LIMITS.toolDescription, "description")}`,
      ...sizeOf(result),
    }),
  };
}

function buildToolset(result: UnifiedResult): Built {
  const id = result.rank?.name ?? result.path;
  const description = cleanCandidateText(result.rank?.description);
  const count = result.rank?.toolCount;
  if (!description) {
    return unjudgeable(result, "toolset", id);
  }
  const size = count === undefined ? "" : ` (${count} tools)`;
  return {
    candidate: candidate(result, {
      kind: "toolset",
      id,
      label: candidateLabel(`${count === undefined ? "" : `${count} tools: `}${firstSentence(description)}`),
      text: `${id}${size}: ${clip(description, CANDIDATE_TEXT_LIMITS.toolDescription, "description")}`,
      ...sizeOf(result),
    }),
  };
}

function buildFlow(result: UnifiedResult): Built {
  const name = result.rank?.name ?? result.path;
  const workspaceId = result.rank?.workspaceId;
  const id = workspaceId ? `${name} ws:${workspaceId}` : name;
  const description = cleanCandidateText(result.rank?.description);
  const steps = (result.rank?.stepNames ?? []).map((step) => step.trim()).filter(Boolean);
  if (!description && steps.length === 0) {
    return unjudgeable(result, "flow", id);
  }
  const body = description || `steps: ${steps.join(", ")}`;
  return {
    candidate: candidate(result, {
      kind: "flow",
      id,
      label: candidateLabel(
        description ? firstSentence(description) : `flow with ${steps.length} steps: ${steps.join(", ")}`,
      ),
      text: `${name}: ${clip(body, CANDIDATE_TEXT_LIMITS.summary, "description")}`,
    }),
  };
}

function buildTrigger(result: UnifiedResult): Built {
  const name = result.rank?.name ?? result.path;
  const event = cleanCandidateText(result.rank?.event);
  const workspace = result.rank?.workspaceId ? ` ws:${result.rank.workspaceId}` : "";
  if (result.type === "provider") {
    const id = `provider:${name}${workspace}`;
    const description = cleanCandidateText(result.rank?.description);
    const head = `${name}${event ? ` (${event} event provider)` : ""}`;
    return {
      candidate: candidate(result, {
        kind: "trigger",
        id,
        label: candidateLabel(description ? firstSentence(description) : head),
        text: description ? `${head}: ${clip(description, CANDIDATE_TEXT_LIMITS.summary, "description")}` : head,
      }),
    };
  }
  const id = `trigger:${name}${workspace}`;
  if (!event) {
    return unjudgeable(result, "trigger", id);
  }
  return {
    candidate: candidate(result, {
      kind: "trigger",
      id,
      label: candidateLabel(`${event} starts flow ${name}`),
      text: `trigger on ${event}, starts flow ${name}`,
    }),
  };
}

function buildAgent(result: UnifiedResult): Built {
  const agentId = result.rank?.name ?? result.path;
  if (result.provider.startsWith("fts5")) {
    const title = cleanCandidateText(result.rank?.title);
    const matched = cleanCandidateText(result.rank?.matchedText);
    if (!matched && !title) {
      return unjudgeable(result, "agent", agentId);
    }
    const head = title && title !== agentId ? `${title} (${agentId})` : agentId;
    return {
      candidate: candidate(result, {
        kind: "agent",
        id: agentId,
        label: candidateLabel(matched ? `${title || agentId}: ${firstSentence(matched)}` : head),
        text: matched ? `${head}: ${clip(matched, CANDIDATE_TEXT_LIMITS.matchedText, "excerpt")}` : head,
        agentId,
      }),
    };
  }
  const displayName = cleanCandidateText(result.rank?.displayName) || agentId;
  const domain = cleanCandidateText(result.rank?.domain);
  const strengths = cleanCandidateText(result.rank?.description);
  const head = `${displayName}${domain ? ` (${domain})` : ""}`;
  return {
    candidate: candidate(result, {
      kind: "agent",
      id: agentId,
      label: candidateLabel(strengths ? `${displayName}: ${firstSentence(strengths)}` : head),
      text: strengths ? `${head}: ${clip(strengths, CANDIDATE_TEXT_LIMITS.summary, "description")}` : head,
      agentId,
    }),
  };
}

function buildTemplate(result: UnifiedResult): Built {
  const id = result.rank?.name;
  if (!id) {
    // The verbose zero-hit catalogue listing is a page, not a template.
    return null;
  }
  const names = [...new Set([result.rank?.displayName, result.rank?.title].map(cleanCandidateText).filter(Boolean))];
  const category = cleanCandidateText(result.rank?.category);
  const sentence = firstSentence(cleanCandidateText(result.rank?.description));
  const head = `${names.join(", ") || id}${category ? ` (${category})` : ""}`;
  return {
    candidate: candidate(result, {
      kind: "template",
      id,
      label: candidateLabel(sentence ? `${head}: ${sentence}` : head),
      text: sentence ? `${head}: ${clip(sentence, CANDIDATE_TEXT_LIMITS.summary, "sentence")}` : head,
    }),
  };
}

/** Files the platform writes at the root of every Memory Space: its own
 *  scaffolding, never an answer (lane C's organic check, 2026-09-25). */
const MEMORY_SPACE_SCAFFOLD = new Set(["SUMMARY.md", "READ.md", "WRITE.md", "NOTES.md", "RECALL.md"]);

/** Fold-only rows get a longer label: it is the only text available here. */
const FOLD_ONLY_LABEL = 160;

/**
 * A Fold hit. When its source's root has a copy on this host (a Memory
 * Space, or a Fold root that `fromFoldPath` maps back), the identifier is the
 * local absolute path with its lines. Otherwise the file exists only inside
 * Fold, such as its own clone of a GitHub project, and the identifier is
 * `fold:<slug> <path>:<lines>`, which is exactly what the read action takes
 * (`context_search({ action: "read", source, path, lines })`); its label is
 * Fold's summary, and a repository source's label names the repository.
 */
function buildFold(result: UnifiedResult, roots: CandidateRoots): Built {
  const source = sourceOf(result);
  const foldSlug = foldSlugOf(source);
  // A commit from Fold's git source, a note in a Memory Space, else a file or
  // a free-standing note.
  const kind: CandidateKind =
    result.rank?.origin === "git"
      ? "commit"
      : foldSlug && roots.memorySpaceSlugs?.has(foldSlug)
        ? "memory"
        : result.filePath
          ? "file"
          : "note";
  const filePath = result.filePath ?? "";
  const lines = filePath && result.path.startsWith(filePath) ? result.path.slice(filePath.length) : "";
  if (filePath && !filePath.includes("/") && MEMORY_SPACE_SCAFFOLD.has(filePath)) {
    return unjudgeable(result, kind, result.path);
  }
  const localRoot = foldSlug ? roots.foldRoots.get(foldSlug) : undefined;
  const fileKey = !filePath
    ? undefined
    : filePath.startsWith("/")
      ? roots.localiseFoldPath
        ? roots.localiseFoldPath(filePath)
        : path.posix.normalize(filePath)
      : localRoot
        ? path.posix.join(localRoot, filePath)
        : undefined;
  const foldOnly = !!filePath && !fileKey && !!foldSlug;
  const id = fileKey ? `${fileKey}${lines}` : foldOnly ? `${legacyFoldTag(foldSlug)} ${filePath}${lines}` : result.path;
  const refPath =
    foldSlug && filePath && !filePath.startsWith("/")
      ? { path: filePath, ...(lines.startsWith(":") && lines.length > 1 ? { lines: lines.slice(1) } : {}) }
      : undefined;
  const title = cleanCandidateText(result.rank?.title);
  const summary = cleanCandidateText(result.rank?.description ?? result.snippet);
  if (!summary && !title) {
    return unjudgeable(result, kind, id);
  }
  const sections = (result.rank?.sectionTitles ?? []).map(cleanCandidateText).filter(Boolean);
  const repo = foldSlug ? roots.foldRepos?.get(foldSlug) : undefined;
  const sourceName = repo ?? (foldSlug ? roots.foldSourceNames?.get(foldSlug) : undefined);
  const sourcePrefix = sourceName ? `[${sourceName}] ` : "";
  const head = filePath
    ? `${sourcePrefix}${result.path}${title ? ` ${title}` : ""}`
    : `${sourcePrefix}${title || result.path}`;
  const text =
    `${head}: ${clip(summary || title, CANDIDATE_TEXT_LIMITS.summary, "summary")}` +
    (sections.length > 0 ? ` Sections: ${sections.join("; ")}` : "");
  const skillName =
    path.posix.basename(filePath) === "SKILL.md" ? path.posix.basename(path.posix.dirname(filePath)) : "";
  const label = foldOnly
    ? candidateLabel(repo ? `${repo} · ${filePath}${lines}: ${summary || title}` : summary || title, FOLD_ONLY_LABEL)
    : // A note's id is its title; a label repeating it would say it twice.
      !filePath && title && id.startsWith(title)
      ? ""
      : candidateLabel(title || firstSentence(summary));
  return {
    candidate: candidate(result, {
      kind,
      id,
      label,
      text,
      ...(foldSlug ? { foldSlug } : {}),
      ...(fileKey ? { fileKey } : {}),
      ...(foldOnly ? { foldOnly } : {}),
      ...(refPath ? { refPath } : {}),
      ...(skillName && skillName !== "." ? { skillName } : {}),
    }),
  };
}

function buildJobOrTask(result: UnifiedResult, kind: "job" | "task"): Built {
  const id = result.path;
  const title = cleanCandidateText(result.rank?.title);
  const matched = cleanCandidateText(result.rank?.matchedText);
  if (!title && !matched) {
    return unjudgeable(result, kind, id);
  }
  const status = result.rank?.status ? ` [${result.rank.status}]` : "";
  const head = `${title || id}${status}`;
  return {
    candidate: candidate(result, {
      kind,
      id,
      label: candidateLabel(head),
      text: matched ? `${head}: ${clip(matched, CANDIDATE_TEXT_LIMITS.matchedText, "excerpt")}` : head,
    }),
  };
}

/**
 * The lines the search indexer writes after a workspace file's path, above
 * its text: the workspace's name, slug and description (search-indexer
 * `sources/plugin-db.ts`), for `stripIndexHeader`.
 */
export function indexedWorkspaceHeader(workspace: { name?: string; slug?: string; description?: string }): string[] {
  return [workspace.name, workspace.slug, workspace.description].filter(
    (line): line is string => typeof line === "string" && line.trim() !== "",
  );
}

/** The ellipsis SQLite's snippet() puts where it cut the text
 *  (search-indexer `server.ts`). */
const SNIPPET_ELLIPSIS = "...";

/**
 * A full-text workspace file's matched text without the search indexer's
 * header block. The indexer writes the document as the file's path, the
 * workspace's name, slug and description (one per line), a blank line, then
 * the file's text (search-indexer `sources/plugin-db.ts`,
 * `workspace-content.ts`), and its snippet can open anywhere in that. A
 * snippet that opens at the path is inside the block up to the first blank
 * line. One that opens further in (behind the snippet's ellipsis) loses its
 * leading lines while they are the block's own, the first one possibly cut.
 */
export function stripIndexHeader(raw: string, workspacePath: string, header: readonly string[] = []): string {
  const known = [workspacePath, ...header.flatMap((entry) => entry.split("\n"))]
    .map((line) => line.trim())
    .filter(Boolean);
  const lines = raw.split("\n");
  const plain = lines.map((line) => line.replace(/<\/?mark>/g, "").trim());
  const cut = plain[0]?.startsWith(SNIPPET_ELLIPSIS) ?? false;
  const fromStart = !cut && !!workspacePath && plain[0] === workspacePath;
  let index = 0;
  for (; index < lines.length; index += 1) {
    const text = index === 0 && cut ? plain[0].slice(SNIPPET_ELLIPSIS.length).trim() : plain[index];
    if (!text) {
      // The blank line that closes the block goes with it.
      index += index > 0 ? 1 : 0;
      break;
    }
    const inBlock = fromStart || known.some((line) => line === text || (index === 0 && cut && line.endsWith(text)));
    if (!inBlock) {
      break;
    }
  }
  return index === 0 ? raw : lines.slice(index).join("\n");
}

function buildWorkspaceFile(result: UnifiedResult, roots: CandidateRoots): Built {
  const workspaceId = result.rank?.workspaceId;
  const workspacePath = result.rank?.workspacePath ?? "";
  const id = result.path;
  const fileKey = workspaceId ? joinRoot(roots.workspaceRoots.get(workspaceId), workspacePath) : undefined;
  if (fileKey && isMemorySpaceScaffold(fileKey, roots)) {
    return unjudgeable(result, "file", fileKey);
  }
  // A highlight in the indexer's header means the path or the workspace
  // matched, not the file. What is left must carry a match.
  const rest = stripIndexHeader(
    result.rank?.matchedText ?? "",
    workspacePath,
    workspaceId ? roots.workspaceHeaders?.get(workspaceId) : undefined,
  );
  const matched = cleanCandidateText(rest);
  if (!hasHighlight(rest) || !matched) {
    return unjudgeable(result, "file", id);
  }
  return {
    candidate: candidate(result, {
      kind: "file",
      // One read shape with Fold rows: the absolute path when the workspace
      // root resolves, the same path the duplicate merge keys on.
      id: fileKey ?? id,
      // The matched text alone: the id already is the path.
      label: candidateLabel(textFromFirstMatch(rest)),
      text: `${workspacePath || id}: ${clip(matched, CANDIDATE_TEXT_LIMITS.matchedText, "excerpt")}`,
      ...(fileKey ? { fileKey } : {}),
    }),
  };
}

/** A scaffold file directly in a Memory Space's system root. */
function isMemorySpaceScaffold(file: string, roots: CandidateRoots): boolean {
  return (
    MEMORY_SPACE_SCAFFOLD.has(path.posix.basename(file)) &&
    (roots.memorySpaceRoots ?? []).some((root) => isSamePath(root, path.posix.dirname(file)))
  );
}

/** A full-text skill row: the description of the body the caller would load
 *  when the provider read it, else the matched text of the body. */
function buildFtsSkill(result: UnifiedResult): Built {
  const name = result.rank?.name ?? result.path.replace(/^skill:/, "");
  const description = cleanCandidateText(result.rank?.description);
  const matched = cleanCandidateText(result.rank?.matchedText);
  const body = description || matched;
  if (!body) {
    return unjudgeable(result, "skill", name);
  }
  return {
    candidate: candidate(result, {
      kind: "skill",
      id: name,
      label: candidateLabel(firstSentence(matched || description)),
      text: `${name}: ${clip(body, CANDIDATE_TEXT_LIMITS.skillDescription, "description")}`,
      skillName: name,
      ...sizeOf(result),
    }),
  };
}

/**
 * A platform system entry: indexed with role `system`, or stored as a user row
 * behind the transcript's system prefix (`SYSTEM_EVENT_TEXT_PREFIX`, owned by
 * `sessions/system-entry.ts`). A chat that matched only these, such as the
 * platform's own low-disk notice, holds nothing about the search.
 */
function isSystemEntry(row: UnifiedResult): boolean {
  if (row.session?.role?.toLowerCase() === "system") {
    return true;
  }
  return (row.rank?.matchedText ?? "")
    .replace(/<\/?mark>/g, "")
    .trimStart()
    .startsWith(SYSTEM_EVENT_TEXT_PREFIX);
}

/**
 * One chat, from every full-text row it matched: its title, the date and up
 * to two matched messages as `speaker: text`. A message counts only when the
 * index highlighted a match in its own text; a chat with none matched only on
 * its title and is dropped (decision 11).
 *
 * Who said it leads the label, outside any fence and ahead of the shortening:
 * the chat's agent, whether the chat is public, and the first message's
 * speaker (audit item A3). When any of it is a visitor's, an external
 * sender's or a public chat's, the title and the text go inside an untrusted
 * fence, for the agent and for the ranker alike. The fence is put on last, so
 * no clipping cuts it and no cleaning strips it.
 */
function buildChat(rows: SourceHit[]): Built {
  const first = rows[0];
  const sessionKey = first.session!.sessionKey;
  const chat = first.session!.speaker;
  const title =
    cleanCandidateText(rows.find((row) => row.session?.sessionTitle)?.session?.sessionTitle) || "Untitled chat";
  const messages = rows
    .filter(
      (row) =>
        (row.type === "session_message" || row.type === "compaction_report") &&
        // A summary meaning search found carries no highlight: it matched by meaning, not by its words.
        (hasHighlight(row.rank?.matchedText) || (row.matchedBy === "meaning" && row.type === "compaction_report")) &&
        !isSystemEntry(row),
    )
    .map((row) => ({
      speaker: row.session!.speaker,
      text: cleanCandidateText(row.rank?.matchedText),
      entryId: row.session?.entryId,
      date: formatCandidateDate(row.rank?.createdAt, row.session?.entryTs),
      byMeaning: row.matchedBy === "meaning",
    }))
    .filter((message) => message.text)
    .slice(0, 2);
  // A chat whose title alone meaning search found: the title is what matched, said as such.
  const titleByMeaning = rows.some((row) => row.type === "session" && row.matchedBy === "meaning");
  if (messages.length === 0 && !titleByMeaning) {
    return { unjudgeable: { kind: "chat", id: toChatReference(sessionKey), source: sourceOf(first) } };
  }
  if (messages.length === 0) {
    return { candidate: chatTitleByMeaning(first, sessionKey, title, rows) };
  }
  const date = messages[0].date || formatCandidateDate(first.rank?.updatedAt ?? first.rank?.createdAt);
  const head = `"${title}"${date ? ` (${date})` : ""}`;
  // A subagent, cron or a2a chat's title is its prompt or preamble, and some
  // chats are titled with their own key: decided by the kind of session the
  // key names, never by what the title says. The date and the matched text
  // label those.
  const titleSaysNothing =
    isSubagentSessionKey(sessionKey) ||
    isCronSessionKey(sessionKey) ||
    isA2aSessionKeyShape(sessionKey) ||
    title === sessionKey ||
    /^agent:\S+$/.test(title);
  const labelHead = titleSaysNothing ? date : head;
  const sources = [...new Set(rows.flatMap(sourcesOf))];
  const chatTag = `agent ${chat.agentId}${chat.publicChat ? ` · public chat${chat.publicChatUnverified ? " (unverified)" : ""}` : ""}`;
  const lead = messages[0].speaker;
  // The title is made from the chat's user rows: a stranger's chat fences it
  // even when only the agent's replies matched.
  const titleUntrusted = chatRowSpeaker({ sessionKey, docType: "session", publicChat: chat.publicChat }).untrusted;
  const untrusted = titleUntrusted || messages.some((message) => message.speaker.untrusted);
  const label = candidateLabel(labelHead ? `${labelHead}: "${messages[0].text}"` : `"${messages[0].text}"`);
  const text = `${head}: ${messages
    .map(
      (message) =>
        `${message.speaker.label}${message.byMeaning ? " (summary, matched by meaning)" : ""}: ${clip(message.text, CANDIDATE_TEXT_LIMITS.chatMessage, "message")}`,
    )
    .join(" / ")}`;
  const from = chatFenceSender({
    ...chat,
    label: [...new Set(messages.map((message) => message.speaker.label))].join(" and "),
  });
  const fence = (value: string) => (untrusted ? fenceChatTextInline(value, from) : value);
  return {
    candidate: {
      kind: "chat",
      id: toChatReference(sessionKey, messages[0].entryId),
      label: `[${chatTag} · ${lead.kind === "agent" ? "the agent" : lead.label}] ${fence(label)}`,
      text: `[${chatTag}] ${fence(text)}`,
      source: sourceOf(first),
      sources,
      budgetSource: sourceOf(first),
      ...(first.bucket ? { bucket: first.bucket } : {}),
      names: namesOf(title),
      contentKey: messages.map((message) => message.text.toLowerCase()).join("\n"),
      ...(untrusted
        ? { untrusted: true, bareLabel: `[${chatTag} · ${lead.kind === "agent" ? "the agent" : lead.label}] ${label}` }
        : {}),
    },
  };
}

/**
 * A chat only its title tied to the question, by meaning. The title is the
 * chat's own words, so it is fenced exactly when a keyword hit on it would be.
 */
function chatTitleByMeaning(first: SourceHit, sessionKey: string, title: string, rows: SourceHit[]): Candidate {
  const chat = first.session!.speaker;
  const date = formatCandidateDate(first.rank?.updatedAt ?? first.rank?.createdAt);
  const chatTag = `agent ${chat.agentId}${chat.publicChat ? ` · public chat${chat.publicChatUnverified ? " (unverified)" : ""}` : ""}`;
  const untrusted = chatRowSpeaker({ sessionKey, docType: "session", publicChat: chat.publicChat }).untrusted;
  const head = `"${title}"${date ? ` (${date})` : ""}`;
  const from = chatFenceSender({ ...chat, label: "the chat's title" });
  const fence = (value: string) => (untrusted ? fenceChatTextInline(value, from) : value);
  return {
    kind: "chat",
    id: toChatReference(sessionKey),
    label: `[${chatTag} · title] ${fence(candidateLabel(head))}`,
    text: `[${chatTag}] ${fence(`${head}: the chat's title, matched by meaning`)}`,
    source: sourceOf(first),
    sources: [...new Set(rows.flatMap(sourcesOf))],
    budgetSource: sourceOf(first),
    // The bucket of the source that found it, as every candidate carries: without it the row waits for leftovers.
    ...(first.bucket ? { bucket: first.bucket } : {}),
    names: namesOf(title),
    contentKey: title.toLowerCase(),
    ...(untrusted ? { untrusted: true, bareLabel: `[${chatTag} · title] ${candidateLabel(head)}` } : {}),
  };
}

function buildOne(result: UnifiedResult, roots: CandidateRoots): Built {
  const source = sourceOf(result);
  if (source.startsWith(LEGACY_FOLD_TAG_PREFIX) || source === "fold") {
    return buildFold(result, roots);
  }
  switch (source) {
    case "skills":
      return buildSkill(result);
    case "tools":
      return result.type === "toolset" ? buildToolset(result) : buildTool(result);
    case "flows":
      return buildFlow(result);
    case "triggers":
      return buildTrigger(result);
    case "agents":
      return buildAgent(result);
    case "forge_templates":
      return buildTemplate(result);
    case "fts5":
      switch (result.type) {
        case "job":
          return buildJobOrTask(result, "job");
        case "task":
          return buildJobOrTask(result, "task");
        case "workspace_file":
          return buildWorkspaceFile(result, roots);
        case "agent":
          return buildAgent(result);
        case "skill":
          return buildFtsSkill(result);
        default:
          return null;
      }
    default:
      return null;
  }
}

/**
 * Every hit, in the fan-out's order, as a candidate or as a drop. Full-text
 * rows of one chat become one candidate, placed where the chat's first row was.
 */
export function buildCandidates(
  results: readonly SourceHit[],
  roots: CandidateRoots,
): { candidates: Candidate[]; unjudgeable: UnjudgeableHit[] } {
  const candidates: Candidate[] = [];
  const dropped: UnjudgeableHit[] = [];
  const chats = new Map<string, SourceHit[]>();
  for (const result of results) {
    const sessionKey = result.session?.sessionKey;
    if (sessionKey && sourceOf(result) === "fts5") {
      const rows = chats.get(sessionKey);
      if (rows) {
        rows.push(result);
      } else {
        chats.set(sessionKey, [result]);
      }
    }
  }
  const placedChats = new Set<string>();
  const take = (built: Built) => {
    if (!built) {
      return;
    }
    if ("candidate" in built) {
      candidates.push(built.candidate);
    } else {
      dropped.push(built.unjudgeable);
    }
  };
  for (const result of results) {
    const sessionKey = result.session?.sessionKey;
    if (sessionKey && sourceOf(result) === "fts5") {
      if (!placedChats.has(sessionKey)) {
        placedChats.add(sessionKey);
        take(buildChat(chats.get(sessionKey)!));
      }
      continue;
    }
    take(buildOne(result, roots));
  }
  return { candidates, unjudgeable: dropped };
}

// ---------------------------------------------------------------------------
// Raw mode's relevance gates
// ---------------------------------------------------------------------------

/**
 * A catalogue row raw mode would not show takes no ranking slot. Forge
 * templates under FORGE_TEMPLATES_MIN_SCORE go (raw mode's floor, applied in
 * `orderAndCapForgeTemplateResults`); the primary-field gate for templates and
 * agents lives in their scorers, which both modes share, and ranked mode never
 * relaxes it.
 */
export function applyCatalogueGates<T extends UnifiedResult>(results: readonly T[]): T[] {
  return results.filter(
    (result) =>
      result.provider !== "forge_templates" || result.score == null || result.score >= FORGE_TEMPLATES_MIN_SCORE,
  );
}

// ---------------------------------------------------------------------------
// Name matches first
// ---------------------------------------------------------------------------

/**
 * Words for the name rule: lowercased, split on anything that is not a letter
 * or a digit in any script, one-character words dropped. No aliases and no
 * stemming: "localizer" is not "local", and "g1" is not "Generation One".
 */
export function nameTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 2);
}

/** A phrase is at least this many words: two ("writing style") forced in
 *  every note that says them (#868); #855's phrase was five. */
export const EXACT_PHRASE_MIN_WORDS = 3;

/** Whether `words` holds `run` as consecutive entries. */
function holdsRun(words: readonly (string | null)[], run: readonly string[]): boolean {
  return words.some((_, start) => run.every((word, offset) => words[start + offset] === word));
}

/** Something inside a word that makes it a URL, a domain name, a file path or
 *  a code identifier rather than prose (a hyphen does not). */
const IDENTIFIER_JOIN = /[./\\_@:=?#&]/;

/**
 * Prose words for the phrase rule, by the name rule's tokenisation, with a
 * break (null) where a URL, domain name, file path or code identifier stands,
 * so a phrase never matches a passing mention such as fold.example.com.
 */
function proseWords(text: string): (string | null)[] {
  return text.split(/\s+/).flatMap((chunk) => {
    const word = chunk.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    return IDENTIFIER_JOIN.test(word) ? [null] : nameTokens(word);
  });
}

/**
 * Whether one of the search's own texts (`query`, `keywords`) appears in the
 * candidate as a phrase: its words, by the name rule's tokenisation, in order
 * and next to each other in the candidate's text or label (as prose, never
 * inside a URL, domain name, file path or code identifier), or in its
 * identifier or one of its names (#855). Case, punctuation and spacing between
 * the words do not matter; a text of fewer than `EXACT_PHRASE_MIN_WORDS` words
 * never matches.
 */
export function hasExactPhrase(candidate: Candidate, searchTexts: ReadonlyArray<string | undefined>): boolean {
  const phrases = searchTexts
    .map((text) => nameTokens(text ?? ""))
    .filter((words) => words.length >= EXACT_PHRASE_MIN_WORDS);
  if (phrases.length === 0) {
    return false;
  }
  const fields = [
    ...[candidate.text, candidate.label].map(proseWords),
    ...[candidate.id, ...(candidate.names ?? [])].map(nameTokens),
  ];
  return fields.some((words) => phrases.some((phrase) => holdsRun(words, phrase)));
}

/** The kinds a caller can name: what the next call takes is their name. */
const NAMED_KINDS: ReadonlySet<CandidateKind> = new Set([
  "skill",
  "tool",
  "toolset",
  "flow",
  "trigger",
  "agent",
  "template",
]);

/** Every letter and digit run, lowercased: a name's whole token sequence. */
function nameSequence(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * Whether the caller named this skill, tool, toolset, flow, trigger, agent or
 * template: its identifier or one of its names appears whole, as a token
 * sequence, in the texts given (the call's `keywords` and `query`, #868), so
 * `writing-style` and "writing style" both name the skill `writing-style`.
 * Only a name of two tokens or more, or one with a separator in it, counts:
 * a one-word name is too common to be a naming.
 */
export function hasExactName(candidate: Candidate, callerTexts: ReadonlyArray<string | undefined>): boolean {
  if (!NAMED_KINDS.has(candidate.kind)) {
    return false;
  }
  const texts = callerTexts.map((text) => nameSequence(text ?? "")).filter((words) => words.length > 0);
  return [candidate.id, ...(candidate.names ?? [])].some((name) => {
    const tokens = nameSequence(name);
    const named = tokens.length >= 2 || (tokens.length === 1 && /[^\p{L}\p{N}]/u.test(name.trim()));
    return named && texts.some((words) => holdsRun(words, tokens));
  });
}

/**
 * Before the budget, a candidate whose name carries every word of the search
 * (`keywords`, else `query`) moves to the front of its own source's queue,
 * keeping the source's order among such matches. Only order within a source
 * changes: every position keeps its source, nothing is added, and the caps and
 * gates have already run. A project's own concept note that Fold returned
 * twelfth was cut by the budget on a live search while templates held slots.
 */
export function prioritiseNameMatches(candidates: readonly Candidate[], searchText: string | undefined): Candidate[] {
  const wanted = [...new Set(nameTokens(searchText ?? ""))];
  if (wanted.length === 0) {
    return [...candidates];
  }
  const matches = (candidate: Candidate) => {
    const have = new Set((candidate.names ?? []).flatMap(nameTokens));
    return wanted.every((token) => have.has(token));
  };
  const queues = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const queue = queues.get(candidate.budgetSource) ?? [];
    queue.push(candidate);
    queues.set(candidate.budgetSource, queue);
  }
  for (const [source, queue] of queues) {
    queues.set(source, [
      ...queue.filter(matches).map((candidate) => ({ ...candidate, nameMatch: true })),
      ...queue.filter((candidate) => !matches(candidate)),
    ]);
  }
  const taken = new Map<string, number>();
  return candidates.map((candidate) => {
    const index = taken.get(candidate.budgetSource) ?? 0;
    taken.set(candidate.budgetSource, index + 1);
    return queues.get(candidate.budgetSource)![index];
  });
}
