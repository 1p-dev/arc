/**
 * What an agent that holds `ui_show` is told about cards on every turn: two
 * lines and the names of the templates it can fill, about 650 bytes
 * (planning/ui-cards DECISIONS 49, 53 and 55). Nothing else about cards rides every
 * turn. A template is taught when the agent reaches for it: `ui_show` with a
 * template and no data, or `ui_templates get <name>`, returns its fields,
 * what to show for its kind of data and an example
 * (`ui-cards/registry/guide.ts`); building a card from components is the
 * `ui-cards` skill's. An agent that does not hold the tool is told nothing
 * and pays nothing: the section is empty and nothing is read.
 *
 * A SANDBOXED AGENT gets its own two lines and the built-in template names
 * only (`builtinOnly` on the source's scope): its cards and their guides
 * never draw a project's template or a saved view
 * (`ui-cards/registry/expand.ts`), it holds no `ui_update`, and it cannot
 * load the `ui-cards` skill. The built-in list changes only with a release,
 * so it is rendered each turn and not pinned.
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
 * renders the nano layer with no list. The caps and the default ten are the
 * canon's (`canon/ui-cards-quick-list.ts`).
 */

import {
  QUICK_LIST_DEFAULT_TEMPLATES,
  QUICK_LIST_MAX_MORE_NAMES,
  QUICK_LIST_MAX_ROWS,
  QUICK_LIST_NAME_MAX_CHARS,
  QUICK_LIST_NAME_PATTERN,
  QUICK_LIST_ROW_CONTENT_MAX_CHARS,
} from "../../canon/ui-cards-quick-list.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { getSessionProjectId } from "../../projects/store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

/** The tool whose holders see this section. */
export const UI_SHOW_TOOL = "ui_show";

/** The tool that changes a shown card in place. */
export const UI_UPDATE_TOOL = "ui_update";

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
  /** The built-in templates and the canon's default rows only: a sandboxed agent's list. */
  builtinOnly?: boolean;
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

/**
 * The nano layer: every agent that holds `ui_show` carries exactly these bytes,
 * then the template names. Components first when there is a lot to show, in
 * the words that got the operator the best card ("invent a nice ui for me to
 * see these hotels using a2ui"); a template is the quick path for a simple
 * shape; every field filled and several pictures per item (DECISIONS 53, 55).
 */
export const UI_CARDS_NANO = [
  "## Cards",
  `Show what you found as a card with \`${UI_SHOW_TOOL}\`: invent a nice UI for the person to see it. With a lot to show (pictures, prices, ratings, links, details), load the \`${UI_CARDS_SKILL}\` skill and compose it from components.`,
  `For a quick, simple ask (a confirm, a choice, a form, a short list) use a template: \`${UI_SHOW_TOOL}\` with only \`template\` teaches its fields. Fill every field you have, several pictures per item; \`${UI_UPDATE_TOOL}\` changes a shown card.`,
].join("\n");

/**
 * A sandboxed agent's two lines: it asks with built-in templates, holds no
 * `ui_update`, and cannot load the `ui-cards` skill.
 */
export const UI_CARDS_NANO_SANDBOXED = [
  "## Cards",
  `Show choices, confirmations and forms as a card with \`${UI_SHOW_TOOL}\`, not as text.`,
  `Fill a template: first call \`${UI_SHOW_TOOL}\` with only \`template\` to learn its fields, then with \`data\`.`,
].join("\n");

/** What the names-only list of templates starts with. */
const QUICK_LIST_LEAD = "Templates: ";

/**
 * A template's one-line text as a search result or a quick-list row carries
 * it: one line, whitespace collapsed, control and invisible formatting
 * characters removed, no backticks, a pipe escaped.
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
 * Why a template cannot be on a project's quick list, or undefined when it
 * can: an empty use-for or data shape, or its one-line text over the canon's
 * cap. The section names templates only, but `ui_quicklist set` still asks
 * this of every name it is given (`ui-cards/registry/quick-list.ts`), so a
 * listed template always has the line `ui_templates search` shows for it.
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
 * Render the template names the section lists, from a template list: the
 * names `rowOrder` gives that the list carries, in that order (the canon's
 * default ten unless a project's own list is given), then every other
 * template by name, sorted, up to the canon's caps, then how many more there
 * are. Pure. Empty when there is nothing to name.
 *
 * A template whose name is not a slug is left out (the agent could not pass
 * it back), and `warn` says so.
 */
export function renderQuickList(
  templates: readonly QuickListTemplate[],
  warn: (message: string) => void = (message) => console.warn(message),
  rowOrder: readonly string[] = QUICK_LIST_DEFAULT_TEMPLATES,
): string {
  const known = new Set<string>();
  for (const template of Array.isArray(templates) ? templates : []) {
    const name = typeof template?.name === "string" ? template.name : "";
    if (!QUICK_LIST_NAME_PATTERN.test(name) || name.length > QUICK_LIST_NAME_MAX_CHARS) {
      warn(
        `[ui-cards] quick list: left out a template whose name is not a slug of at most ${QUICK_LIST_NAME_MAX_CHARS} characters`,
      );
      continue;
    }
    known.add(name);
  }
  const first = [...new Set(rowOrder)].filter((name) => known.has(name)).slice(0, QUICK_LIST_MAX_ROWS);
  // Sorted by name, so the list does not depend on the order the source happened to list its templates in.
  const rest = [...known].filter((name) => !first.includes(name)).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const names = [...first, ...rest];
  if (names.length === 0) {
    return "";
  }
  const shown = names.slice(0, QUICK_LIST_MAX_ROWS + QUICK_LIST_MAX_MORE_NAMES);
  const more = names.length - shown.length;
  return `${QUICK_LIST_LEAD}${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`;
}

/** The current list from the registered source, or undefined when there is none or it failed. */
function renderFromSource(projectId: string, builtinOnly = false): string | undefined {
  const source = sourceState.source;
  if (!source) {
    return undefined;
  }
  try {
    const listed = source(builtinOnly ? { projectId, builtinOnly } : { projectId });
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

/** Whether this turn's agent holds `ui_show`, in any tier it may call or load. */
export function holdsUiShow(tools: ToolTiers): boolean {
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
  if (!holdsUiShow(params.tools)) {
    return "";
  }
  if (params.sandboxed) {
    const builtins = sourceState.source ? (renderFromSource("", true) ?? "") : "";
    return builtins ? `${UI_CARDS_NANO_SANDBOXED}\n${builtins}` : UI_CARDS_NANO_SANDBOXED;
  }
  const quickList = await resolveSessionQuickList(params.agentId, params.sessionKey);
  return quickList ? `${UI_CARDS_NANO}\n${quickList}` : UI_CARDS_NANO;
}
