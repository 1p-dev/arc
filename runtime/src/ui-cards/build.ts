import {
  checkBoundLists,
  checkFileListUpdate,
  checkQuestionPicks,
  checkRenderedNodes,
  readDoneLabels,
} from "../canon/a2ui-chat-catalogue.mjs";
import { checkCardFiles } from "./file-chips-check.js";
import { checkCardMedia } from "./media.js";
import { collectDeclaredActions, collectDeclaredFields, readDataPath } from "./spec-fields.js";
import type { CardLimits, CardRecord, CardSpec, CardState, LocatedError, ValidateCardStructure } from "./types.js";
import {
  type A2uiSchemas,
  type CardValidator,
  createCardValidator,
  type ValidateDataModel,
  VAULT_DATA_KEY,
} from "./validate.js";

/**
 * The pure half of `ui_show` and `ui_update`: the same arguments produce the
 * same card whether the tool runs them live or the rebuild replays them from
 * the transcript. The tools add the id, the clock and the store; the rebuild
 * adds the id and the time the transcript recorded.
 */

export const MAX_UI_UPDATE_PATCHES = 50;

export type ShowArgs = Record<string, unknown>;

export type CardBuildDeps = {
  validate: ValidateCardStructure;
  /** The catalogue's data model rules (seam S1, additive); the validator restates them when absent. */
  validateDataModel?: ValidateDataModel;
  limits: CardLimits;
  catalogue: string;
  schemas?: A2uiSchemas;
  resolveProjectId?: (sessionKey: string) => string | null;
};

export type CardBuildContext = {
  sessionKey: string;
  agentId?: string;
  /**
   * The project the card was shown in, as its `ui_show` result recorded it: the rebuild passes it, so a chat moved to
   * another project since keeps the card's own. Absent, the chat's project now (`resolveProjectId`).
   */
  projectId?: string | null;
};

export type CardBuildResult =
  | {
      ok: true;
      record: CardRecord;
      declaredActions: string[];
    }
  | { ok: false; errors: LocatedError[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readStringList(value: unknown, path: string, errors: LocatedError[]): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim())) {
    errors.push({ path, message: "must be a list of action names" });
    return undefined;
  }
  return value.map((item: string) => item.trim());
}

export function createCardBuilder(deps: CardBuildDeps): {
  validator: CardValidator;
  build: (args: ShowArgs, ctx: CardBuildContext, identity: { uiId: string; at: string }) => CardBuildResult;
} {
  const validator = createCardValidator({
    validateCardStructure: deps.validate,
    limits: deps.limits,
    ...(deps.validateDataModel ? { validateDataModel: deps.validateDataModel } : {}),
    ...(deps.schemas ? { schemas: deps.schemas } : {}),
  });

  const build = (args: ShowArgs, ctx: CardBuildContext, identity: { uiId: string; at: string }): CardBuildResult => {
    const errors: LocatedError[] = [];
    const title = typeof args.title === "string" ? args.title.trim() : "";
    if (!title) {
      errors.push({ path: "/title", message: "title is required" });
    } else if (title.length > deps.limits.maxLabelChars) {
      errors.push({
        path: "/title",
        message: `title is ${title.length} characters; the limit is ${deps.limits.maxLabelChars}`,
      });
    }
    const summary = typeof args.summary === "string" && args.summary.trim() ? args.summary.trim() : undefined;
    if (summary && summary.length > deps.limits.maxTextChars) {
      errors.push({
        path: "/summary",
        message: `summary is ${summary.length} characters; the limit is ${deps.limits.maxTextChars}`,
      });
    }
    if (args.components === undefined) {
      errors.push({
        path: "/components",
        message: "components are required to show a card",
        hint: "Start from an a2ui recipe: ui_show with only recipe returns a finished card to adapt.",
      });
    } else if (!Array.isArray(args.components)) {
      errors.push({ path: "/components", message: "components must be a list of components" });
    }
    if (args.data !== undefined && !isPlainObject(args.data)) {
      errors.push({ path: "/data", message: "data must be an object" });
    }
    if (args.wait !== undefined && typeof args.wait !== "boolean") {
      errors.push({ path: "/wait", message: "wait must be true or false" });
    }
    const requestedFinal = readStringList(args.finalActions, "/finalActions", errors);
    if (errors.length > 0) {
      return { ok: false, errors };
    }

    const model = isPlainObject(args.data) ? args.data : {};
    const projectId = ctx.projectId !== undefined ? ctx.projectId : (deps.resolveProjectId?.(ctx.sessionKey) ?? null);
    const finalActions: string[] = requestedFinal ?? [];
    const wait: boolean | undefined = typeof args.wait === "boolean" ? args.wait : undefined;
    const spec: CardSpec = { components: args.components as CardSpec["components"], root: "root" };

    const validated = validator.validate({ spec, data: model });
    if (!validated.ok) {
      return { ok: false, errors: validated.errors };
    }
    const declared = collectDeclaredActions(validated.card);
    const undeclared = finalActions.filter((action) => !declared.has(action));
    if (undeclared.length > 0) {
      return {
        ok: false,
        errors: undeclared.map((action) => ({
          path: `/finalActions/${finalActions.indexOf(action)}`,
          message: `"${action}" is not an action of this card`,
          hint: `Declared: ${[...declared].join(", ") || "none"}.`,
        })),
      };
    }
    const unanswering = doneLabelsOffFinal(validated.card, finalActions);
    if (unanswering.length > 0) {
      return { ok: false, errors: unanswering };
    }
    const waits = wait ?? finalActions.length > 0;
    const record: CardRecord = {
      version: validated.card.version ?? "",
      catalogue: deps.catalogue,
      uiId: identity.uiId,
      sessionKey: ctx.sessionKey,
      projectId,
      title,
      ...(summary ? { summary } : {}),
      spec: validated.card,
      data: validated.data,
      finalActions,
      wait: waits,
      round: 1,
      revision: 1,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: ctx.agentId ?? null,
      notes: null,
      createdAt: identity.at,
      updatedAt: identity.at,
      answeredEntryId: null,
    };
    return { ok: true, record, declaredActions: [...declared] };
  };

  return { validator, build };
}

export type DataPatch = { op: "set" | "merge" | "delete"; path: string; value?: unknown };

export function readDataPatches(raw: unknown): { ok: true; patches: DataPatch[] } | { ok: false; message: string } {
  if (raw === undefined) {
    return { ok: true, patches: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, message: "patches must be a list" };
  }
  if (raw.length > MAX_UI_UPDATE_PATCHES) {
    return { ok: false, message: `at most ${MAX_UI_UPDATE_PATCHES} patches per call` };
  }
  const patches: DataPatch[] = [];
  for (const [index, item] of raw.entries()) {
    if (!isPlainObject(item) || typeof item.path !== "string" || !item.path.startsWith("/") || item.path.length < 2) {
      return { ok: false, message: `patches[${index}] needs a JSON pointer path starting with /` };
    }
    if (item.op !== "set" && item.op !== "merge" && item.op !== "delete") {
      return { ok: false, message: `patches[${index}].op must be set, merge or delete` };
    }
    if (item.op === "merge" && !isPlainObject(item.value)) {
      return { ok: false, message: `patches[${index}] merge needs an object value` };
    }
    if (item.op === "set" && item.value === undefined) {
      return { ok: false, message: `patches[${index}] set needs a value` };
    }
    if (item.path === `/${VAULT_DATA_KEY}` || item.path.startsWith(`/${VAULT_DATA_KEY}/`)) {
      return { ok: false, message: `patches[${index}] may not touch ${VAULT_DATA_KEY}` };
    }
    patches.push({ op: item.op, path: item.path, value: item.value });
  }
  return { ok: true, patches };
}

/** Apply one patch to a copy of the model. Intermediate objects are created for set and merge. */
export function applyDataPatch(model: Record<string, unknown>, patch: DataPatch): Record<string, unknown> {
  const segments = patch.path
    .split("/")
    .slice(1)
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
  const next = structuredClone(model);
  let cursor: Record<string, unknown> | unknown[] = next;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    const existing = Array.isArray(cursor) ? cursor[Number(segment)] : cursor[segment];
    if (isPlainObject(existing) || Array.isArray(existing)) {
      cursor = existing as Record<string, unknown>;
      continue;
    }
    if (patch.op === "delete") {
      return next;
    }
    const created: Record<string, unknown> = {};
    if (Array.isArray(cursor)) {
      cursor[Number(segment)] = created;
    } else {
      cursor[segment] = created;
    }
    cursor = created;
  }
  const last = segments[segments.length - 1];
  if (patch.op === "delete") {
    if (Array.isArray(cursor)) {
      cursor.splice(Number(last), 1);
    } else {
      delete cursor[last];
    }
    return next;
  }
  const slot = cursor as Record<string | number, unknown>;
  const key = Array.isArray(cursor) ? Number(last) : last;
  if (patch.op === "set") {
    slot[key] = structuredClone(patch.value);
    return next;
  }
  const current = slot[key];
  slot[key] = {
    ...(isPlainObject(current) ? current : {}),
    ...structuredClone(patch.value as Record<string, unknown>),
  };
  return next;
}

/**
 * The data model after an answer: each accepted value written at the field it
 * was bound to (`values` is keyed by the bound path without its slash, as the
 * acceptor checked it), so a reload, a second tab and `ui.cards.get` show what
 * was chosen and typed. The live watcher and the rebuild both call this with
 * the values in the answering entry's own marker, so the two agree. A vault
 * path is never a value and is skipped.
 */
export function answerData(data: Record<string, unknown>, values: Record<string, unknown>): Record<string, unknown> {
  let next = data;
  for (const [key, value] of Object.entries(values)) {
    if (!key || key === VAULT_DATA_KEY || key.startsWith(`${VAULT_DATA_KEY}/`)) {
      continue;
    }
    next = applyDataPatch(next, { op: "set", path: `/${key}`, value });
  }
  return next;
}

/**
 * Where an answered card goes when it is opened again for a change of mind,
 * by the operator's reopen or the agent's `ui_update { reset }`: open, the
 * next round, the next revision, no answering entry. The data model keeps the
 * previous answer, so the card opens with it still chosen.
 */
export function reopenedNumbers(card: Pick<CardRecord, "round" | "revision">): { round: number; revision: number } {
  return { round: card.round + 1, revision: card.revision + 1 };
}

/**
 * The data model of a deck that is started over (DECISIONS 93): the reopen that Start over sends after the answer
 * carries the deck's marks cleared, each a deck's marks field (DECISIONS 88) to an empty record, and nothing else. The
 * reopen writes them in the same move as it opens the card, so the stored record is the new round's: on mai the marks
 * stayed in the record, and a reload drew the old result with a live go-again that would send the old round again
 * (live check 2026-10-12, fault 1). The answered tag's round x carries nothing and keeps the answer chosen. Null when
 * the values are anything else; the acceptor refuses such a reopen and the rebuild opens the card as it was.
 */
export function startOverData(
  card: Pick<CardRecord, "spec" | "data">,
  values: Record<string, unknown>,
): Record<string, unknown> | null {
  const entries = Object.entries(values);
  if (entries.length === 0) {
    return null;
  }
  const fields = collectDeclaredFields(card.spec, card.data);
  for (const [key, value] of entries) {
    if (!fields.get(key)?.marks || !isPlainObject(value) || Object.keys(value).length > 0) {
      return null;
    }
  }
  return answerData(card.data, values);
}

export type UpdatePlan =
  | {
      ok: true;
      data: Record<string, unknown>;
      state: CardState;
      round: number;
      revision: number;
      reset: boolean;
      /** Nothing to change: a close asked of a card that asks for nothing, with no patches. The card stays as it is. */
      unchanged?: true;
    }
  | { ok: false; message: string; errors?: LocatedError[] };

/** What `ui_update` says when a close finds nothing to close: the card asks for nothing, so it stays on screen as it was. */
export const UI_UPDATE_NOTHING_TO_CLOSE_MESSAGE =
  "This card asks for nothing, so there is nothing to close: it stays as it is.";

/**
 * Whether a card waits for an answer: it has final actions, or it was shown to wait. Only such a card can be
 * closed; one that only shows something (a list, tiles, a status) has nothing to close, and the chat draws no
 * "Closed" tag on it.
 */
/**
 * A button's `doneLabel` is what the card reads as once that button's press answers it, so it is refused on a button
 * whose action is not one of the card's final actions, where it would never be drawn: the canon holds its shape, but
 * the final actions are the call's, not the card's.
 */
function doneLabelsOffFinal(spec: CardSpec, finalActions: string[]): LocatedError[] {
  const components = spec.components ?? [];
  return [...readDoneLabels(components).keys()]
    .filter((action) => !finalActions.includes(action))
    .map((action) => {
      const index = components.findIndex(
        (component) =>
          component.component === "Button" &&
          typeof (component as { doneLabel?: unknown }).doneLabel === "string" &&
          (component as { action?: { event?: { name?: unknown } } }).action?.event?.name === action,
      );
      return {
        path: `/components/${index}/doneLabel`,
        message: `"${action}" does not answer this card, so its doneLabel would never be drawn`,
        hint: `add "${action}" to finalActions, or leave doneLabel out`,
      };
    });
}

export function waitsForAnswer(card: Pick<CardRecord, "wait" | "finalActions">): boolean {
  return card.wait || card.finalActions.length > 0;
}

/** What `ui_update` says when the patched card would draw past the node cap: the card is left as it was. */
export const UI_UPDATE_SIZE_MESSAGE =
  "The patched card would draw more parts than a card can hold, so the card is unchanged. The error says how many of the list fit: patch within that, or show the rest on another card.";

/**
 * What `ui_update` says when a patch sets a question's pick to what is no option (DECISIONS 88): the card and the
 * channel judge the pick by its value, so a typed answer's own words would be drawn as wrong.
 */
export const UI_UPDATE_PICK_MESSAGE =
  "A question's pick must be one of its options' values, so the card is unchanged. Set the matching option's value, or close the question with no pick when the answer matches none.";

export const UI_UPDATE_MEDIA_MESSAGE =
  "A picture or sound in the patched card cannot be shown, so the card is unchanged. Fix the listed patches and call ui_update again.";

/** What `ui_update` says when a patch keeps or drops a file for the person (`checkFileListUpdate`). */
export const UI_UPDATE_FILES_KEPT_MESSAGE =
  "Once shown, a list of files' kept list is the person's, so the card is unchanged. Offer another file by adding it to both lists in one update; a file once offered stays offered, an answered card's list does not change, and a different set of files is a new card.";

/** What `ui_update` says when a patch offers a file whose path a list of files never takes (`file-chips-check.ts`). */
export const UI_UPDATE_FILES_MESSAGE =
  "A file the patched card offers has a path a card cannot offer, so the card is unchanged. Fix the listed patches and call ui_update again.";

/**
 * What `ui_update` says when a patch makes a list longer than the component that draws it takes, or puts in it what
 * the component cannot draw (a Table's row that is no record, a cell it cannot show; DECISIONS 86), as the canon's
 * `checkBoundLists` finds: the card is left as it was, and each error names the place, what is wrong and what to
 * show instead.
 */
export const UI_UPDATE_LIST_MESSAGE =
  "A list in the patched card would be longer than the component that draws it takes, or hold what it cannot draw, so the card is unchanged. Each error says what is wrong there and what to show instead: patch within it, or show a new card laid out that way.";

/**
 * Whether a patch wrote the list at `pointer` (a pointer into the data model, `/items`): set it, wrote an item into
 * it, or replaced something holding it. A list the patches never touched is the card's as it was shown, and an
 * update elsewhere on the card does not answer for it.
 */
function touchedByPatches(pointer: string, patches: readonly DataPatch[]): boolean {
  return patches.some(
    (patch) =>
      patch.op !== "delete" &&
      (pointer === patch.path || pointer.startsWith(`${patch.path}/`) || patch.path.startsWith(`${pointer}/`)),
  );
}

export type UpdatePlanDeps = {
  limits: Pick<CardLimits, "maxDataBytes">;
};

/**
 * Where a media error in the patched data model sits in `ui_update`'s own
 * arguments: under the value of the last patch that wrote it
 * (`/patches/2/value/1/image`). A value no patch wrote keeps its place in the
 * data model (`/data/...`).
 */
function locateInPatches(path: string, patches: readonly DataPatch[]): string {
  if (!path.startsWith("/data/")) {
    return path;
  }
  const pointer = path.slice("/data".length);
  for (let index = patches.length - 1; index >= 0; index -= 1) {
    const patch = patches[index];
    if (patch.op !== "delete" && (pointer === patch.path || pointer.startsWith(`${patch.path}/`))) {
      return `/patches/${index}/value${pointer.slice(patch.path.length)}`;
    }
  }
  return path;
}

/**
 * What `ui_update`'s arguments do to a card, decided without touching the store.
 *
 * Patches address the data model the card's components bind, the data the
 * agent gave `ui_show`.
 */
export function planCardUpdate(card: CardRecord, args: Record<string, unknown>, deps: UpdatePlanDeps): UpdatePlan {
  const limits = deps.limits;
  if (args.close === true && args.reset === true) {
    return { ok: false, message: "close and reset are exclusive" };
  }
  const parsed = readDataPatches(args.patches);
  if (!parsed.ok) {
    return parsed;
  }
  if (parsed.patches.length === 0 && args.close !== true && args.reset !== true) {
    return { ok: false, message: "nothing to do: pass patches, close or reset" };
  }
  let data = card.data;
  for (const patch of parsed.patches) {
    data = applyDataPatch(data, patch);
  }
  const bytes = Buffer.byteLength(JSON.stringify(data), "utf8");
  if (bytes > limits.maxDataBytes) {
    return { ok: false, message: `data would be ${bytes} bytes; the limit is ${limits.maxDataBytes}` };
  }
  if (readDataPath(data, `/${VAULT_DATA_KEY}`) !== undefined) {
    return { ok: false, message: `the data model may not seed ${VAULT_DATA_KEY}` };
  }
  if (parsed.patches.length > 0) {
    // Every list and bound structured visual the patches wrote (Table, Chart, OrgChart, Flow, Timeline, Meter, and
    // capped lists), against the cap and shape of the component that draws it (`checkBoundLists` invokes `chartInData`,
    // `orgChartInData`, `flowInData`, `timelineInData` and `meterInData`), as `ui_show` holds them; and any fault the
    // patches brought where they did not write: options set without a question's answer leave the reveal
    // (`/data/reveal/answer`) pointing at nothing (DECISIONS 88). A fault the card had before the patches is not theirs.
    const lists = checkBoundLists(card.spec, data);
    const before = lists.ok ? undefined : checkBoundLists(card.spec, card.data);
    const had = new Set(before && !before.ok ? before.errors.map((error) => `${error.path} ${error.message}`) : []);
    const grown = lists.ok
      ? []
      : lists.errors.filter(
          (error) =>
            touchedByPatches(error.path.slice("/data".length), parsed.patches) ||
            !had.has(`${error.path} ${error.message}`),
        );
    if (grown.length > 0) {
      return {
        ok: false,
        message: UI_UPDATE_LIST_MESSAGE,
        errors: grown.map((error) => ({ ...error, path: locateInPatches(error.path, parsed.patches) })),
      };
    }
    // The drawn-node cap, as `ui_show` holds it: the media check below walks the drawn card only up to it.
    const nodes = checkRenderedNodes(card.spec, data);
    if (!nodes.ok) {
      return {
        ok: false,
        message: UI_UPDATE_SIZE_MESSAGE,
        errors: nodes.errors.map((error) => ({ ...error, path: locateInPatches(error.path, parsed.patches) })),
      };
    }
    // A question's pick, set for a typed answer, is an option's value (DECISIONS 88), as the press door holds a tap.
    const picks = checkQuestionPicks(card.spec, data);
    const pickedBefore = picks.ok ? undefined : checkQuestionPicks(card.spec, card.data);
    const pickedHad = new Set(
      pickedBefore && !pickedBefore.ok ? pickedBefore.errors.map((error) => `${error.path} ${error.message}`) : [],
    );
    const wrongPicks = picks.ok ? [] : picks.errors.filter((error) => !pickedHad.has(`${error.path} ${error.message}`));
    if (wrongPicks.length > 0) {
      return {
        ok: false,
        message: UI_UPDATE_PICK_MESSAGE,
        errors: wrongPicks.map((error) => ({ ...error, path: locateInPatches(error.path, parsed.patches) })),
      };
    }
    // Every picture and sound the patched card can draw, as `ui_show` checks
    // them (seam S10): a bad handle is refused here, not nulled when the card is
    // read, and the per-card cap counts what the patches added.
    const media = checkCardMedia(card.spec, data);
    if (!media.ok) {
      return {
        ok: false,
        message: UI_UPDATE_MEDIA_MESSAGE,
        errors: media.errors.map((error) => ({ ...error, path: locateInPatches(error.path, parsed.patches) })),
      };
    }
    // A list of files' kept list is the person's once shown: a patch offers or takes back files, never keeps for them.
    const kept = checkFileListUpdate(card.spec, card.data, data, { answered: card.state === "answered" });
    if (!kept.ok) {
      return {
        ok: false,
        message: UI_UPDATE_FILES_KEPT_MESSAGE,
        errors: kept.errors.map((error) => ({ ...error, path: locateInPatches(error.path, parsed.patches) })),
      };
    }
    // Every path a list of files offers, as `ui_show` holds them: a patch may offer another file, never a hostile path.
    const files = checkCardFiles(card.spec, data);
    if (!files.ok) {
      return {
        ok: false,
        message: UI_UPDATE_FILES_MESSAGE,
        errors: files.errors.map((error) => ({ ...error, path: locateInPatches(error.path, parsed.patches) })),
      };
    }
  }
  let state: CardState = card.state;
  let round = card.round;
  const reset = args.reset === true;
  if (reset) {
    if (card.state === "answered") {
      round = reopenedNumbers(card).round;
    }
    state = "open";
  }
  // A card that asks for nothing has nothing to close: a close leaves a display card as it is (layout-3, fault 2).
  if (args.close === true && waitsForAnswer(card)) {
    state = "closed";
  } else if (args.close === true && parsed.patches.length === 0 && !reset) {
    return { ok: true, data, state, round, revision: card.revision, reset, unchanged: true };
  }
  return { ok: true, data, state, round, revision: card.revision + 1, reset };
}
