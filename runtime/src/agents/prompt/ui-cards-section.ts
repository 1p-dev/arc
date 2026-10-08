/**
 * What an agent that holds `ui_show` is told about cards: the nano layer (a few
 * lines saying it can show rather than tell, naming the tool, the quick list
 * and the `ui-cards` skill) and the quick-access list of templates
 * (planning/ui-cards/AGENT-TEACHING.md section 1, TEMPLATES.md "The quick-access
 * list"). An agent that does not hold the tool, and every sandboxed agent, is
 * told nothing and pays nothing: the section is empty and nothing is read.
 *
 * WHERE IT SITS. In the terminal block (`appendFinalSystemContext`), after the
 * `## Available Tools` table, never in the shared cached prefix: which agents
 * hold the tool differs by role, so the shared prefix cannot carry it.
 *
 * WHY THE LIST IS FROZEN PER SESSION. The template list can change while a chat
 * is running (a template saved mid-session, a project's own list edited), and a
 * changed byte in the system prompt throws away the cache of every message
 * behind it (operator ruling 2026-09-11, DECISIONS 13). So the block is
 * rendered once per session and pinned on the session's entry as
 * `uiQuickList`, stamped with what it was rendered for: the session id, its
 * compaction count and its project. Later turns reuse the pinned bytes while
 * the stamp still matches. A new session (a new session id), a compaction (the
 * count moves) or a project move (the project changes) fails the match, and
 * the next build takes the current list -- at the moments the prompt cache is
 * already being rebuilt. Keying on the stamp rather than clearing the pin at
 * those events means no reset, compaction or move path has to know the pin
 * exists, and an older pin that a stale whole-entry write puts back is simply
 * a pin whose stamp no longer matches.
 *
 * WHERE THE LIST COMES FROM. `listTemplates()` (seam S4, the templates lane) is
 * handed in at boot through {@link registerQuickListTemplateSource}, the way the
 * operator's card facts are (`infra/operator-card-facts.ts`): this module does
 * not import the template store, and a process that never registered a source
 * renders the nano layer with no list. The caps, the default ten and the
 * templates never listed are the canon's (`canon/ui-cards-quick-list.ts`).
 */

import {
  QUICK_LIST_DEFAULT_TEMPLATES,
  QUICK_LIST_MAX_MORE_NAMES,
  QUICK_LIST_MAX_ROWS,
  QUICK_LIST_NAME_MAX_CHARS,
  QUICK_LIST_NAME_PATTERN,
  QUICK_LIST_NEVER_LISTED,
  QUICK_LIST_ROW_CONTENT_MAX_CHARS,
} from "../../canon/ui-cards-quick-list.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { getSessionProjectId } from "../../projects/store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

/** The tool whose holders see this section. */
export const UI_SHOW_TOOL = "ui_show";

/** The on-demand skill that teaches building a card from components. */
export const UI_CARDS_SKILL = "ui-cards";

/** One template as `listTemplates()` describes it (seam S4). */
export type QuickListTemplate = {
  name: string;
  version: number;
  useFor: string;
  dataShape: string;
};

/**
 * What a source may answer with beside a bare list: the templates, and the
 * ordered names the table's rows are drawn from (the card registry's quick
 * list for the chat's project, `ui-cards/registry/quick-list.ts`). Without
 * `rows`, the rows are the canon's default ten.
 */
export type QuickListSourceResult = {
  templates: readonly QuickListTemplate[];
  rows?: readonly string[];
};

/**
 * Where the templates come from. Seam S4's `listTemplates()` takes no
 * argument and is assignable as it is; the card registry's source reads the
 * scope and answers with the project's own list.
 */
export type QuickListTemplateSource = (scope: {
  projectId: string;
}) => readonly QuickListTemplate[] | QuickListSourceResult;

/** The rendered quick list as pinned on a session entry, with the stamp it was rendered for. */
export type QuickListPin = {
  text: string;
  sessionId: string;
  compactionCount: number;
  projectId: string;
};

/**
 * The session entry as this module reads and writes it. The pin is one more
 * field on the entry's JSON document, as `participants` is, so it needed no
 * migration; it is written only through the store's partial-update path.
 */
type SessionEntryWithQuickList = SessionEntry & { uiQuickList?: QuickListPin };

type SourceState = { source?: QuickListTemplateSource };

const sourceState = resolveGlobalSingleton<SourceState>(Symbol.for("easy.uiCardsQuickListSource"), () => ({}));

/**
 * Hand the prompt builder the template list (or `null` to detach). Registered
 * at boot; a later registration replaces the earlier one, so a repeat is a
 * no-op rather than a second source.
 */
export function registerQuickListTemplateSource(source: QuickListTemplateSource | null): void {
  sourceState.source = source ?? undefined;
}

/** Tests only: forget the registered source. */
export function resetQuickListTemplateSourceForTests(): void {
  sourceState.source = undefined;
}

/** The nano layer: every agent that holds `ui_show` carries exactly these bytes. */
export const UI_CARDS_NANO = [
  "## Cards",
  "",
  `You can show things as well as tell them. When you have options to choose from, results, items with pictures or prices, a form to fill in, or progress to report, show a card with \`${UI_SHOW_TOOL}\` instead of writing it out.`,
  `Fill a template from the quick list below by name (\`${UI_SHOW_TOOL}\` with \`template\`, \`data\` and \`title\`). If none fits, load the \`${UI_CARDS_SKILL}\` skill and build the card from components.`,
].join("\n");

/** The quick list's heading, which the nano layer points at. */
const QUICK_LIST_HEADING = "### Quick list";

const NEVER_LISTED: ReadonlySet<string> = new Set(QUICK_LIST_NEVER_LISTED);

/**
 * A cell's text as a table row carries it: one line, whitespace collapsed,
 * control and invisible formatting characters removed, no backticks, a pipe
 * escaped. Nothing a template's strings contain can end the row, open a code
 * span that swallows the next cell, or start a heading of its own.
 */
function cellText(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  return value
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\p{Cf}`]/gu, "")
    .replace(/ {2,}/g, " ")
    .trim()
    .replace(/\|/g, "\\|");
}

/**
 * Why a template cannot be a row of the table, or undefined when it can: an
 * empty use-for or data shape, or a row's content over the canon's cap,
 * measured on the text as the row carries it. The renderer asks this of
 * every row, and `ui_quicklist set` asks it of every name it is given
 * (`ui-cards/registry/quick-list.ts`), so the tool never accepts a list the
 * renderer would then move off the table.
 */
export function quickListRowProblem(template: QuickListTemplate): string | undefined {
  const useFor = cellText(template.useFor);
  const dataShape = cellText(template.dataShape);
  const width = template.name.length + useFor.length + dataShape.length;
  return !useFor
    ? "its useFor is empty"
    : !dataShape
      ? "its dataShape is empty"
      : width > QUICK_LIST_ROW_CONTENT_MAX_CHARS
        ? `its name, useFor and dataShape are ${width} characters, over ${QUICK_LIST_ROW_CONTENT_MAX_CHARS}`
        : undefined;
}

/**
 * Render the quick list from a template list: the templates `rowOrder` names
 * that the list carries, in that order, as table rows (the canon's default
 * ten unless a project's own list is given); every other template named on
 * the closing line. Pure. Empty when there is nothing to name.
 *
 * A template whose name is not a slug is left out altogether (the agent could
 * not pass it back). A row with no use-for or data shape, or whose content is
 * over the canon's row cap, is not clipped: the template moves to the closing
 * line, still usable by name, and `warn` says which and why.
 */
export function renderQuickList(
  templates: readonly QuickListTemplate[],
  warn: (message: string) => void = (message) => console.warn(message),
  rowOrder: readonly string[] = QUICK_LIST_DEFAULT_TEMPLATES,
): string {
  const byName = new Map<string, QuickListTemplate>();
  for (const template of Array.isArray(templates) ? templates : []) {
    const name = typeof template?.name === "string" ? template.name : "";
    if (!QUICK_LIST_NAME_PATTERN.test(name) || name.length > QUICK_LIST_NAME_MAX_CHARS) {
      warn(
        `[ui-cards] quick list: left out a template whose name is not a slug of at most ${QUICK_LIST_NAME_MAX_CHARS} characters`,
      );
      continue;
    }
    if (NEVER_LISTED.has(name) || byName.has(name)) {
      continue;
    }
    byName.set(name, template);
  }

  const rows: string[] = [];
  const inRows = new Set<string>();
  for (const name of rowOrder) {
    if (rows.length >= QUICK_LIST_MAX_ROWS) {
      break;
    }
    const template = byName.get(name);
    if (!template) {
      continue;
    }
    const why = quickListRowProblem(template);
    if (why) {
      warn(`[ui-cards] quick list: \`${name}\` named on the closing line instead of a row: ${why}`);
      continue;
    }
    rows.push(`| \`${name}\` | ${cellText(template.useFor)} | \`${cellText(template.dataShape)}\` |`);
    inRows.add(name);
  }

  // Sorted by name, so the closing line does not depend on the order the
  // source happened to list its templates in.
  const rest = [...byName.keys()].filter((name) => !inRows.has(name)).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (rows.length === 0 && rest.length === 0) {
    return "";
  }
  const lines = [QUICK_LIST_HEADING];
  if (rows.length > 0) {
    lines.push("", "| Template | Use for | Data |", "| --- | --- | --- |", ...rows);
  }
  if (rest.length > 0) {
    const named = rest.slice(0, QUICK_LIST_MAX_MORE_NAMES);
    const more = rest.length - named.length;
    lines.push(
      "",
      `Also by name: ${named.map((name) => `\`${name}\``).join(", ")}${more > 0 ? `, and ${more} more` : ""}.`,
    );
  }
  return lines.join("\n");
}

/** The current list from the registered source, or undefined when there is none or it failed. */
function renderFromSource(projectId: string): string | undefined {
  const source = sourceState.source;
  if (!source) {
    return undefined;
  }
  try {
    const listed = source({ projectId });
    if (Array.isArray(listed)) {
      return renderQuickList(listed);
    }
    const { templates, rows } = listed as QuickListSourceResult;
    return renderQuickList(templates, undefined, rows ?? QUICK_LIST_DEFAULT_TEMPLATES);
  } catch (error) {
    // Fail open: the turn goes without the list, and nothing is pinned, so
    // the next turn tries again.
    console.warn(`[ui-cards] quick list: the template source failed: ${(error as Error)?.message ?? String(error)}`);
    return undefined;
  }
}

function stampOf(entry: SessionEntry, projectId: string): Omit<QuickListPin, "text"> {
  return {
    sessionId: entry.sessionId,
    compactionCount: typeof entry.compactionCount === "number" ? entry.compactionCount : 0,
    projectId,
  };
}

function pinMatches(pin: QuickListPin | undefined, stamp: Omit<QuickListPin, "text">): pin is QuickListPin {
  return (
    !!pin &&
    typeof pin.text === "string" &&
    pin.sessionId === stamp.sessionId &&
    pin.compactionCount === stamp.compactionCount &&
    pin.projectId === stamp.projectId
  );
}

/**
 * The session's quick list: the pinned bytes while the stamp matches,
 * otherwise the current list, pinned for the turns that follow. Without a
 * session entry to pin on, the current list as it is.
 */
async function resolveSessionQuickList(agentId: string, sessionKey: string): Promise<string> {
  if (!sourceState.source) {
    return "";
  }
  let storePath: string | undefined;
  let entry: SessionEntryWithQuickList | undefined;
  try {
    storePath = resolveStorePath(undefined, { agentId });
    entry = sessionKey ? (SessionStore.get(storePath, sessionKey) as SessionEntryWithQuickList | undefined) : undefined;
  } catch (error) {
    console.warn(
      `[ui-cards] quick list: could not read the session entry: ${(error as Error)?.message ?? String(error)}`,
    );
    entry = undefined;
  }
  let projectId: string | undefined;
  try {
    projectId = sessionKey ? getSessionProjectId(sessionKey) : undefined;
  } catch {
    // An unreadable assignment is not a project move: keep the pinned one.
    projectId = entry?.uiQuickList?.projectId;
  }
  projectId ??= "";

  if (!entry || !storePath) {
    return renderFromSource(projectId) ?? "";
  }
  const pinned = entry.uiQuickList;
  if (pinMatches(pinned, stampOf(entry, projectId))) {
    return pinned.text;
  }

  const text = renderFromSource(projectId);
  if (text === undefined) {
    return "";
  }
  let winner = text;
  try {
    await SessionStore.update(storePath, sessionKey, async (live) => {
      const stamp = stampOf(live, projectId);
      const current = (live as SessionEntryWithQuickList).uiQuickList;
      if (pinMatches(current, stamp)) {
        // Another build of this session pinned first: its bytes are the session's.
        winner = current.text;
        return null;
      }
      const patch: Partial<SessionEntryWithQuickList> = { uiQuickList: { text, ...stamp } };
      return patch;
    });
  } catch (error) {
    console.warn(`[ui-cards] quick list: could not pin the list: ${(error as Error)?.message ?? String(error)}`);
  }
  return winner;
}

/** The tiers of one turn's tool visibility, by name: any tier the agent may call or load counts. */
type ToolTiers = {
  forceLoaded: ReadonlyArray<{ name: string }>;
  hinted: ReadonlyArray<{ name: string }>;
  discoverable: ReadonlyArray<{ name: string }>;
};

/** Whether this turn's agent holds `ui_show`. A sandboxed agent never does in stage 1. */
export function holdsUiShow(tools: ToolTiers, sandboxed: boolean): boolean {
  if (sandboxed) {
    return false;
  }
  return [tools.forceLoaded, tools.hinted, tools.discoverable].some((tier) =>
    tier.some((tool) => tool.name === UI_SHOW_TOOL),
  );
}

/**
 * The cards section for one turn: the nano layer and the session's frozen
 * quick list, or the empty string for an agent that does not hold `ui_show`.
 */
export async function buildUiCardsSection(params: {
  agentId: string;
  sessionKey: string;
  sandboxed: boolean;
  tools: ToolTiers;
}): Promise<string> {
  if (!holdsUiShow(params.tools, params.sandboxed)) {
    return "";
  }
  const quickList = await resolveSessionQuickList(params.agentId, params.sessionKey);
  return quickList ? `${UI_CARDS_NANO}\n\n${quickList}` : UI_CARDS_NANO;
}
