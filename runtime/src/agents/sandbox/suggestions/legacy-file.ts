/**
 * The `SUGGESTIONS.md` an older build appended to, read once so its entries
 * become rows (migration `2026-10-20-sandbox-suggestions-from-files`).
 *
 * EVERY BYTE OF IT IS UNTRUSTED, HEADERS INCLUDED. A visitor could have had the
 * agent write a line shaped like an entry header inside an observation, and
 * nothing in the file tells the two apart. So the parse trusts nothing it
 * reads: the agent a row belongs to is the agent whose workspace the file is
 * in, never the name in a header; a kind or topic is kept only when it is one
 * the store accepts; a date only when it parses and is not in the future. Every
 * row is stored as `imported`, and the owner's view says what that means.
 *
 * BOUNDED. The file had no cap, so the read takes at most the last
 * `LEGACY_IMPORT_MAX_BYTES` and the import the last
 * `LEGACY_IMPORT_MAX_ENTRIES` entries; the file itself is left where it is, so
 * nothing past either bound is lost. A symlink or anything but a regular file
 * is not read at all.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { AGENT_SUGGESTIONS_FILE } from "../../../canon/agent-write-only-workspace-files.js";
import type { PlayerOneConfig } from "../../../config/config.js";
import { resolveUserPath } from "../../../utils.js";
import { resolveAgentConfig } from "../../agent-scope.js";
import { isAgentJailed } from "../../policy/local-resource-principal.js";
import { resolveAgentWorkspaceDirSync } from "../../registry/agent-workspace.js";
import { SUGGESTION_RECORD_TOOL_NAME } from "../../tools/suggestion-record.js";
import { resolveSandboxConfigForAgent } from "../config.js";
import { resolveSandboxWorkspaceDir } from "../shared.js";
import {
  plainSuggestionText,
  SUGGESTION_KINDS,
  SUGGESTION_TEXT_MAX_CHARS,
  SUGGESTION_TOPIC_RE,
  type SuggestionKind,
} from "./store.js";

export const LEGACY_IMPORT_MAX_BYTES = 4 * 1024 * 1024;
export const LEGACY_IMPORT_MAX_ENTRIES = 500;

/** The topic and kind a row gets when nothing in the file says otherwise. */
const FALLBACK_TOPIC = "imported";
const FALLBACK_KIND: SuggestionKind = "observation";
const CUT_MARK = " [cut at import]";

/** The header line the old tool wrote: `## <YYYY-MM-DD HH:MM> -- <agent> -- <kind> -- topic:<topic>`. */
const HEADER_RE = /^## (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) -- .* -- ([a-z]+) -- topic:(\S+)\s*$/;

/** The lines the old tool opened a new file with, which are not anybody's suggestion. */
const PREAMBLE_LINES = new Set([
  "# Suggestions for review",
  "Append-only log written by the agent via `suggestion_record`. Humans review manually and promote items to KNOWLEDGE/ or to new tools.",
]);

export type ImportedSuggestion = {
  id: string;
  agentId: string;
  kind: SuggestionKind;
  topic: string;
  text: string;
  createdAtMs: number;
};

export type LegacySuggestionsFile = { content: string; mtimeMs: number; truncated: boolean };

/**
 * Where an agent's old tool may have written: the agent's workspace, and, for
 * a jailed agent whose sandbox did not mount that workspace read-write, the
 * per-agent sandbox copy the run was pointed at instead. A copy per chat or
 * one shared between agents cannot be told apart by agent, so it is reported
 * (`unattributed`) and not read; it stays hidden from the jail as before.
 *
 * Only for an agent that could have had the tool: a jailed agent, or one whose
 * own lists name it (a support agent). A file of that name in any other
 * agent's workspace is somebody's own document, not a notebook.
 */
export function legacySuggestionsDirs(
  config: PlayerOneConfig,
  agentId: string,
): { dirs: string[]; unattributed: boolean } {
  const tools = resolveAgentConfig(config, agentId)?.tools as { allow?: unknown; alsoAllow?: unknown } | undefined;
  const named = [tools?.allow, tools?.alsoAllow].some(
    (list) => Array.isArray(list) && list.includes(SUGGESTION_RECORD_TOOL_NAME),
  );
  if (!isAgentJailed(agentId) && !named) {
    return { dirs: [], unattributed: false };
  }
  const dirs = new Set<string>([resolveAgentWorkspaceDirSync(agentId, { config })]);
  const sandbox = resolveSandboxConfigForAgent(config, agentId);
  let unattributed = false;
  if (isAgentJailed(agentId) && sandbox.workspaceAccess !== "rw") {
    if (sandbox.scope === "agent") {
      dirs.add(resolveSandboxWorkspaceDir(resolveUserPath(sandbox.workspaceRoot), `agent:${agentId}`));
    } else {
      unattributed = true;
    }
  }
  return { dirs: [...dirs], unattributed };
}

/**
 * Read an agent's old file, or null when there is none to read. Opened without
 * following a symlink, and checked to be a regular file on the open handle, so
 * the name cannot be swapped for a link between a check and the read.
 */
export async function readLegacySuggestionsFile(workspaceDir: string): Promise<LegacySuggestionsFile | null> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(
      path.join(workspaceDir, AGENT_SUGGESTIONS_FILE),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") {
      return null;
    }
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return null;
    }
    const length = Math.min(stat.size, LEGACY_IMPORT_MAX_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, stat.size - length);
    return { content: buffer.toString("utf8"), mtimeMs: stat.mtimeMs, truncated: stat.size > length };
  } finally {
    await handle.close();
  }
}

function headerDate(stamp: string, fallbackMs: number, nowMs: number): number {
  const parsed = Date.parse(`${stamp.replace(" ", "T")}:00Z`);
  return Number.isFinite(parsed) && parsed <= nowMs ? parsed : fallbackMs;
}

function cut(text: string): string {
  return text.length <= SUGGESTION_TEXT_MAX_CHARS
    ? text
    : `${text.slice(0, SUGGESTION_TEXT_MAX_CHARS - CUT_MARK.length)}${CUT_MARK}`;
}

/** Split an old file into rows for `agentId`. Pure: the clock and the file's date come in. */
export function parseLegacySuggestions(params: {
  agentId: string;
  file: LegacySuggestionsFile;
  nowMs: number;
}): ImportedSuggestion[] {
  const { agentId, file, nowMs } = params;
  const fallbackMs = Math.min(file.mtimeMs, nowMs);
  const lines = file.content.replace(/\r\n?/g, "\n").split("\n");
  // A read that started part-way through the file starts part-way through an
  // entry: everything before the first header is that entry's tail, so it goes.
  const firstHeader = lines.findIndex((line) => HEADER_RE.test(line));
  type Draft = { header: string; kind: SuggestionKind; topic: string; createdAtMs: number; body: string[] };
  const drafts: Draft[] = [];
  const leading = firstHeader === -1 ? lines : lines.slice(0, firstHeader);
  if (!file.truncated) {
    const loose = leading.filter((line) => !PREAMBLE_LINES.has(line.trim()));
    drafts.push({ header: "", kind: FALLBACK_KIND, topic: FALLBACK_TOPIC, createdAtMs: fallbackMs, body: loose });
  }
  for (const line of firstHeader === -1 ? [] : lines.slice(firstHeader)) {
    const header = HEADER_RE.exec(line);
    if (!header) {
      drafts.at(-1)?.body.push(line);
      continue;
    }
    const [, stamp, kind, topic] = header;
    drafts.push({
      header: line,
      kind: (SUGGESTION_KINDS as readonly string[]).includes(kind) ? (kind as SuggestionKind) : FALLBACK_KIND,
      topic: SUGGESTION_TOPIC_RE.test(topic) ? topic : FALLBACK_TOPIC,
      createdAtMs: headerDate(stamp, fallbackMs, nowMs),
      body: [],
    });
  }
  const rows: ImportedSuggestion[] = [];
  drafts.forEach((draft, ordinal) => {
    const text = cut(plainSuggestionText(draft.body.join("\n")));
    if (!text) {
      return;
    }
    const digest = createHash("sha256")
      .update([agentId, String(ordinal), draft.header, text].join("\u0000"))
      .digest("hex")
      .slice(0, 32);
    rows.push({
      id: `imported-${digest}`,
      agentId,
      kind: draft.kind,
      topic: draft.topic,
      text,
      createdAtMs: draft.createdAtMs,
    });
  });
  return rows.slice(-LEGACY_IMPORT_MAX_ENTRIES);
}
