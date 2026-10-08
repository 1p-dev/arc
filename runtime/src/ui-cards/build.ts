import { checkCardMedia } from "./media.js";
import { eitherPictures, fillPictures, type PictureLookup, picturesFromFills } from "./pictures.js";
import { collectDeclaredActions, collectDeclaredFields, collectValueFieldKeys, readDataPath } from "./spec-fields.js";
import type {
  CardLimits,
  CardRecord,
  CardSpec,
  CardState,
  CardTemplateRef,
  ExpandTemplate,
  LocatedError,
  PictureFill,
  ValidateCardStructure,
} from "./types.js";
import { type A2uiSchemas, type CardValidator, createCardValidator, type ValidateDataModel, VAULT_DATA_KEY } from "./validate.js";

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
  expand: ExpandTemplate;
  limits: CardLimits;
  catalogue: string;
  schemas?: A2uiSchemas;
  resolveProjectId?: (sessionKey: string) => string | null;
  /**
   * The JSON Schema of a template's data as the chat's project resolves it (at
   * a version, when the rebuild replays a card), so a picture is filled only
   * into a field the template declares. Absent, or null for a name, no picture
   * is filled.
   */
  templateSchema?: (name: string, ctx: { projectId: string | null; version?: number; builtinOnly?: boolean }) => unknown;
};

export type CardBuildContext = {
  sessionKey: string;
  agentId?: string;
  /** The template version the card was shown with, when the rebuild replays a `ui_show`; absent, the current one. */
  templateVersion?: number;
  /** A sandboxed agent's card: built-in templates only (`ExpandContext.builtinOnly`). */
  builtinTemplatesOnly?: boolean;
  /**
   * The pictures this chat holds by page (`ui-cards/pictures.ts`): an item of
   * a template card that names a page and has no picture gets that page's.
   * The tools read them from the session's tool results; the rebuild, from
   * what the tool recorded beside its result.
   */
  pictures?: PictureLookup;
};

export type CardBuildResult =
  | {
      ok: true;
      record: CardRecord;
      declaredActions: string[];
      /** Pictures that were filled in but left out again because the filled card did not build. */
      droppedPictures?: PictureFill[];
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

/**
 * A template card filled again from new template data: `ui_show`'s own build
 * at the card's id, title, summary, final actions, wait and template version,
 * so the spec follows the data (pictures turn an items list into a picture
 * list, a new row draws) and every check `ui_show` makes runs again.
 */
export type RefillTemplateCard = (
  card: CardRecord,
  templateData: Record<string, unknown>,
  pictures?: PictureLookup,
) => CardBuildResult;

export function createCardBuilder(deps: CardBuildDeps): {
  validator: CardValidator;
  build: (args: ShowArgs, ctx: CardBuildContext, identity: { uiId: string; at: string }) => CardBuildResult;
  refill: RefillTemplateCard;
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
      errors.push({ path: "/title", message: `title is ${title.length} characters; the limit is ${deps.limits.maxLabelChars}` });
    }
    const summary = typeof args.summary === "string" && args.summary.trim() ? args.summary.trim() : undefined;
    if (summary && summary.length > deps.limits.maxTextChars) {
      errors.push({ path: "/summary", message: `summary is ${summary.length} characters; the limit is ${deps.limits.maxTextChars}` });
    }
    const hasTemplate = typeof args.template === "string" && args.template.trim().length > 0;
    const hasComponents = args.components !== undefined;
    if (hasTemplate === hasComponents) {
      errors.push({
        path: hasTemplate ? "/components" : "/template",
        message: "pass exactly one of template or components",
        hint: "A template takes data; components are a card you built yourself.",
      });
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

    const data = isPlainObject(args.data) ? args.data : {};
    const projectId = deps.resolveProjectId?.(ctx.sessionKey) ?? null;
    let spec: CardSpec;
    let model: Record<string, unknown> = data;
    let finalActions: string[] = requestedFinal ?? [];
    let wait: boolean | undefined = typeof args.wait === "boolean" ? args.wait : undefined;
    let template: CardRecord["template"] | undefined;
    let resolvedTitle = title;
    let filled: PictureFill[] = [];

    if (hasTemplate) {
      const name = (args.template as string).trim();
      // Pictures the chat already received, put into the items that name their
      // page and have none (DECISIONS 52), into a copy: `args` stays the
      // agent's own data, and what was filled is recorded beside it.
      let shown = data;
      if (ctx.pictures && deps.templateSchema) {
        let schema: unknown = null;
        try {
          schema = deps.templateSchema(name, {
            projectId,
            ...(ctx.templateVersion !== undefined ? { version: ctx.templateVersion } : {}),
            ...(ctx.builtinTemplatesOnly ? { builtinOnly: true } : {}),
          });
        } catch {
          schema = null;
        }
        if (schema) {
          ({ data: shown, filled } = fillPictures(data, schema, ctx.pictures));
        }
      }
      // The tool's `title` is the card's heading, and so is a template's own
      // `title` field: the agent says it once. Every built-in template admits
      // `title` in its data; the data's own value wins when both are given.
      const templateData = Object.prototype.hasOwnProperty.call(shown, "title") ? shown : { title, ...shown };
      const expanded = deps.expand(name, templateData, {
        limits: deps.limits,
        sessionKey: ctx.sessionKey,
        agentId: ctx.agentId,
        projectId,
        ...(ctx.templateVersion !== undefined ? { version: ctx.templateVersion } : {}),
        ...(ctx.builtinTemplatesOnly ? { builtinOnly: true } : {}),
      });
      if (!expanded.ok && filled.length > 0) {
        return withoutPictures(args, ctx, identity, filled);
      }
      if (!expanded.ok) {
        // The expander locates errors in its own data (`/body`); the agent
        // passed that data as `data`, so it is told `/data/body`. An error on
        // the template itself, or one already under `/data`, is left alone.
        const underData = (path: string): string =>
          path === "/template" || path.startsWith("/template/") || path === "/data" || path.startsWith("/data/")
            ? path
            : `/data${path.startsWith("/") ? path : `/${path}`}`;
        return { ok: false, errors: expanded.errors.map((error) => ({ ...error, path: underData(error.path) })) };
      }
      spec = expanded.spec;
      model = expanded.data;
      finalActions = requestedFinal ?? expanded.finalActions;
      wait = wait ?? expanded.wait;
      // `args` is what the agent passed; the rebuild replays the tool call's
      // own arguments and seeds the title again the same way.
      template = { name, version: expanded.version ?? 1, args: data, ...(filled.length > 0 ? { filled } : {}) };
      resolvedTitle = title || expanded.title || title;
    } else {
      if (!Array.isArray(args.components)) {
        return { ok: false, errors: [{ path: "/components", message: "components must be a list of components" }] };
      }
      spec = { components: args.components as CardSpec["components"], root: "root" };
    }

    const validated = validator.validate({ spec, data: model });
    if (!validated.ok) {
      return filled.length > 0 ? withoutPictures(args, ctx, identity, filled) : { ok: false, errors: validated.errors };
    }
    const declared = collectDeclaredActions(validated.card);
    const undeclared = finalActions.filter((action) => !declared.has(action));
    if (undeclared.length > 0 && filled.length > 0) {
      return withoutPictures(args, ctx, identity, filled);
    }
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
    const waits = wait ?? finalActions.length > 0;
    const record: CardRecord = {
      version: validated.card.version ?? "",
      catalogue: deps.catalogue,
      uiId: identity.uiId,
      sessionKey: ctx.sessionKey,
      projectId,
      title: resolvedTitle,
      ...(summary ? { summary } : {}),
      spec: validated.card,
      data: validated.data,
      ...(template ? { template } : {}),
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

  /**
   * A filled picture never refuses a card the agent's own data makes: when
   * the filled card does not build, the card is built from the agent's data
   * alone, and the pictures left out are reported so the tool can log them.
   * Its refusal, if it has one, is the agent's own to fix.
   */
  const withoutPictures = (
    args: ShowArgs,
    ctx: CardBuildContext,
    identity: { uiId: string; at: string },
    dropped: PictureFill[],
  ): CardBuildResult => {
    const { pictures: _pictures, ...plain } = ctx;
    const built = build(args, plain, identity);
    return built.ok ? { ...built, droppedPictures: dropped } : built;
  };

  const refill: RefillTemplateCard = (card, templateData, pictures) => {
    if (!card.template) {
      return { ok: false, errors: [{ path: "/uiId", message: "this card was not shown from a template" }] };
    }
    return build(
      {
        title: card.title,
        ...(card.summary ? { summary: card.summary } : {}),
        template: card.template.name,
        data: templateData,
        wait: card.wait,
        finalActions: card.finalActions,
      },
      {
        sessionKey: card.sessionKey,
        ...(card.ownerAgentId ? { agentId: card.ownerAgentId } : {}),
        templateVersion: card.template.version,
        // The pictures the card was given before come first, so an item keeps
        // its picture across a patch; a page the patch names anew is looked up.
        pictures: eitherPictures(picturesFromFills(card.template.filled), pictures),
      },
      { uiId: card.uiId, at: card.createdAt },
    );
  };

  return { validator, build, refill };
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
  const segments = patch.path.split("/").slice(1).map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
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
  slot[key] = { ...(isPlainObject(current) ? current : {}), ...structuredClone(patch.value as Record<string, unknown>) };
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

export type UpdatePlan =
  | {
      ok: true;
      data: Record<string, unknown>;
      state: CardState;
      round: number;
      revision: number;
      reset: boolean;
      /** A template card filled again: the spec and the template data that drew it, to store with the data. */
      refilled?: { spec: CardSpec; template: CardTemplateRef };
      /** Nothing to change: a close asked of a card that asks for nothing, with no patches. The card stays as it is. */
      unchanged?: true;
    }
  | { ok: false; message: string; errors?: LocatedError[] };

/** What `ui_update` says when a close finds nothing to close: the card asks for nothing, so it stays on screen as it was. */
export const UI_UPDATE_NOTHING_TO_CLOSE_MESSAGE = "This card asks for nothing, so there is nothing to close: it stays as it is.";

/**
 * Whether a card waits for an answer: it has final actions, or it was shown to wait. Only such a card can be
 * closed; one that only shows something (a list, tiles, a status) has nothing to close, and the chat draws no
 * "Closed" tag on it.
 */
export function waitsForAnswer(card: Pick<CardRecord, "wait" | "finalActions">): boolean {
  return card.wait || card.finalActions.length > 0;
}

export const UI_UPDATE_MEDIA_MESSAGE =
  "A picture or sound in the patched card cannot be shown, so the card is unchanged. Fix the listed patches and call ui_update again.";

export const UI_UPDATE_TEMPLATE_MESSAGE =
  "The template data after these patches does not make a card, so the card is unchanged. Patches address the data you gave ui_show; fix the listed paths and call ui_update again.";

export type UpdatePlanDeps = {
  limits: Pick<CardLimits, "maxDataBytes">;
  /** Fills a template card again from its patched template data (the builder's `refill`). */
  refill: RefillTemplateCard;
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
 * Where a refill's error sits in `ui_update`'s own arguments: a data error
 * under the patch that wrote it (as a media error is), and a final action the
 * patched card no longer offers on the patches as a whole.
 */
function locateRefillError(error: LocatedError, patches: readonly DataPatch[]): LocatedError {
  if (error.path === "/finalActions" || error.path.startsWith("/finalActions/")) {
    return {
      path: "/patches",
      message: `${error.message} after these patches`,
      hint: "Keep what answers the card, or show a new card with ui_show.",
    };
  }
  return { ...error, path: locateInPatches(error.path, patches) };
}

/** Whether a value a press wrote still fits the refilled card's field: the seed's shape when it seeds one, and among its options when it has them. */
function stillFits(previous: unknown, seed: unknown, options: readonly string[] | undefined): boolean {
  if (previous === undefined || previous === null) {
    return false;
  }
  if (seed !== undefined && seed !== null) {
    if (Array.isArray(previous) !== Array.isArray(seed) || (!Array.isArray(seed) && typeof seed !== typeof previous)) {
      return false;
    }
  }
  if (!options) {
    return true;
  }
  const values: unknown[] = Array.isArray(previous) ? previous : [previous];
  return values.every((value) => value === "" || (typeof value === "string" && options.includes(value)));
}

/**
 * A refilled card keeps what was chosen or typed on it: the template's new
 * data model is its seed, so each field a press writes in both the old and
 * the new card takes its old value back while it still fits. An answered or
 * reopened card patched by the agent still shows its answer.
 */
function keepFieldValues(card: Pick<CardRecord, "spec" | "data">, next: Pick<CardRecord, "spec" | "data">): Record<string, unknown> {
  const before = collectValueFieldKeys(card.spec);
  const fields = collectDeclaredFields(next.spec, next.data);
  let data = next.data;
  for (const key of collectValueFieldKeys(next.spec)) {
    if (!before.has(key)) {
      continue;
    }
    const previous = readDataPath(card.data, `/${key}`);
    if (stillFits(previous, readDataPath(data, `/${key}`), fields.get(key)?.options)) {
      data = applyDataPatch(data, { op: "set", path: `/${key}`, value: previous });
    }
  }
  return data;
}

/**
 * What `ui_update`'s arguments do to a card, decided without touching the store.
 *
 * Patches address the data the agent gave `ui_show`, the only shape it has
 * seen. For a card built from components that is the data model itself. For
 * a template card it is the template's data, which the expander turns into a
 * spec and a data model of its own (an item's `name` becomes a row's `title`,
 * its `url` a list of links, and pictures change the layout), so the patched
 * template data fills the template again: the spec follows the data, and
 * every check `ui_show` makes runs again. Patching the expanded data model
 * instead left the spec as it was and wrote names it never reads, a revision
 * the page drew as nothing new (operator report, 2026-10-08).
 */
export function planCardUpdate(
  card: CardRecord,
  args: Record<string, unknown>,
  deps: UpdatePlanDeps,
): UpdatePlan {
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
  let refilled: { spec: CardSpec; template: CardTemplateRef } | undefined;
  if (card.template && parsed.patches.length > 0) {
    let templateData = card.template.args;
    for (const patch of parsed.patches) {
      templateData = applyDataPatch(templateData, patch);
    }
    const built = deps.refill(card, templateData);
    if (!built.ok) {
      return {
        ok: false,
        message: UI_UPDATE_TEMPLATE_MESSAGE,
        errors: built.errors.map((error) => locateRefillError(error, parsed.patches)),
      };
    }
    data = keepFieldValues(card, built.record);
    refilled = { spec: built.record.spec, template: built.record.template ?? { ...card.template, args: templateData } };
  } else {
    for (const patch of parsed.patches) {
      data = applyDataPatch(data, patch);
    }
  }
  const bytes = Buffer.byteLength(JSON.stringify(data), "utf8");
  if (bytes > limits.maxDataBytes) {
    return { ok: false, message: `data would be ${bytes} bytes; the limit is ${limits.maxDataBytes}` };
  }
  if (readDataPath(data, `/${VAULT_DATA_KEY}`) !== undefined) {
    return { ok: false, message: `the data model may not seed ${VAULT_DATA_KEY}` };
  }
  // Every picture and sound the patched card can draw, as `ui_show` checks
  // them (seam S10): a bad handle is refused here, not nulled when the card is
  // read, and the per-card cap counts what the patches added. A refilled
  // template card had them checked by the build.
  if (parsed.patches.length > 0 && !refilled) {
    const media = checkCardMedia(card.spec, data);
    if (!media.ok) {
      return {
        ok: false,
        message: UI_UPDATE_MEDIA_MESSAGE,
        errors: media.errors.map((error) => ({ ...error, path: locateInPatches(error.path, parsed.patches) })),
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
  return { ok: true, data, state, round, revision: card.revision + 1, reset, ...(refilled ? { refilled } : {}) };
}
