/**
 * Pins: the one implementation (operator, 2026-11-10: "centralize the code,
 * because ui will also need it later"). Listing, adding and removing, who
 * and when, the size count and the warn and refuse limits live here, and the
 * rows every caller returns. The `pins` tool, `teammate` start and the
 * gateway's `pins.*` methods are thin callers: each decides who may act on
 * which session, then calls these.
 *
 * Files and texts are written to the session's `pins` (`pins-files.ts`).
 * Skills and tools go through their own loaders (`pins-loaded.ts`), so each
 * keeps one store, and a pin records only who and when beside it. Files,
 * texts and skills count towards the limits; tools count towards neither
 * (operator, 2026-11-10).
 *
 * It stays one file past code-shape's 300 lines because the operator asked
 * for one owner of these operations; the parts that are not operations are
 * split out beside it.
 */
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { pinnedPathRefusal } from "../../sessions/pinned-files.js";
import { checkPinnedFiles, type SessionHandOver } from "../../sessions/session-hand-over.js";
import {
  isDeliveredPin,
  loadedPinId,
  type PinKind,
  type PinnedBy,
  type PinTrigger,
  pinsSizeVerdict,
  readPinTriggers,
  readSessionPins,
  readTextPin,
  samePin,
  samePinner,
  type SessionPin,
} from "../../sessions/session-pins.js";
import {
  deliveredSizes,
  deliveryRefusal,
  type DeliveredItem,
  type PinSize,
  placeFilePins,
  removeDeliveredPin,
  updateDeliveredPinTriggers,
  writeDeliveredPins,
} from "./pins-files.js";
import {
  addToolPins,
  heldSkillNames,
  loadSkillPin,
  removeLoadedPin,
  resolveSkillPin,
  skillSizes,
  updateLoadedSkillPinTriggers,
} from "./pins-loaded.js";
import { onePinChangeAtATime } from "./pins-queue.js";
import { readPinTargetEntry } from "./pins-store.js";

const log = createSubsystemLogger("agents/pins");

export type PinContext = {
  cfg: PlayerOneConfig;
  /** The session the pins are on. */
  sessionKey: string;
  /** Whether that is the calling session itself. */
  self: boolean;
  /** Who acts: the calling session, by key and label, or the operator. */
  pinnedBy: PinnedBy;
  /**
   * Whether the target's runs carry the operator's authority, for an
   * owner-only tool: the caller's own flag on its own session, and another
   * session's own stamp (`SessionEntry.ownerAuthority`).
   */
  ownerRuns: boolean;
  now: number;
};

export type PinsRefusal = { ok: false; message: string };

/** A pin as every caller shows it: who pinned it in the actor's own terms, the time as ISO, a text's first lines. */
export type PinRow = {
  id: string;
  kind: PinKind;
  value: string;
  triggers?: PinTrigger[];
  bytes?: number;
  unreadable?: string;
  pinnedBy: "you" | "operator" | "loaded" | { sessionKey: string; label?: string };
  pinnedAt: string | null;
};

/** The session's pins as they stand: the rows `list` gives, and the files', texts' and skills' total. */
export type PinsState = { pins: PinRow[]; totalBytes: number };

/** A pin, or a skill or tool a loader holds with no pin record: the session loaded it itself. */
type Listed = Pick<SessionPin, "id" | "kind" | "value"> & Partial<Pick<SessionPin, "triggers" | "by" | "at">>;

function rowOf(pin: Listed, actor: PinnedBy, size?: PinSize): PinRow {
  const value = pin.kind === "text" && pin.value.length > 200 ? `${pin.value.slice(0, 200)}...` : pin.value;
  const by = pin.by;
  return {
    id: pin.id,
    kind: pin.kind,
    value,
    ...(pin.triggers && pin.triggers.length > 0 ? { triggers: pin.triggers } : {}),
    ...(size ? { bytes: size.bytes } : {}),
    ...(size?.unreadable ? { unreadable: size.unreadable } : {}),
    pinnedBy: !by ? "loaded" : samePinner(by, actor) ? "you" : "operator" in by ? "operator" : by,
    pinnedAt: pin.at !== undefined ? new Date(pin.at).toISOString() : null,
  };
}

/** Every pin: the files and texts, then every skill and tool the loaders hold, with its record when it has one. */
function listed(entry: SessionEntry): Listed[] {
  const pins = readSessionPins(entry);
  const loaded = (kind: "skill" | "tool", names: readonly string[]): Listed[] =>
    names.map(
      (name) =>
        pins.find((pin) => pin.kind === kind && pin.value === name) ?? {
          id: loadedPinId(kind, name),
          kind,
          value: name,
        },
    );
  return [
    ...pins.filter(isDeliveredPin),
    ...loaded("skill", entry.loadedSkills ?? []),
    ...loaded("tool", entry.loadedTools ?? []),
  ];
}

/** Every file's, text's and skill's size now: what counts towards the limits, tools never (operator, 2026-11-10). */
async function heldSizes(ctx: PinContext, entry: SessionEntry): Promise<PinSize[]> {
  return [...(await deliveredSizes(ctx.cfg, ctx.sessionKey, entry)), ...(await skillSizes(ctx, entry))];
}

async function stateOf(ctx: PinContext, entry: SessionEntry): Promise<PinsState> {
  const sizes = await heldSizes(ctx, entry);
  const byId = new Map(sizes.map((size) => [size.id, size]));
  const pins = listed(entry).map((pin) => rowOf(pin, ctx.pinnedBy, byId.get(pin.id)));
  return { pins, totalBytes: sizes.reduce((sum, size) => sum + size.bytes, 0) };
}

const NO_RECORD: PinsRefusal = { ok: false, message: "The session has no stored record yet." };

async function stateNow(ctx: PinContext): Promise<PinsState> {
  const entry = readPinTargetEntry(ctx.sessionKey);
  return entry ? await stateOf(ctx, entry) : { pins: [], totalBytes: 0 };
}

/** The session's pins and the files', texts' and skills' total. Enforces nothing. */
export async function listPins(ctx: PinContext): Promise<({ ok: true } & PinsState) | PinsRefusal> {
  const entry = readPinTargetEntry(ctx.sessionKey);
  return entry ? { ok: true, ...(await stateOf(ctx, entry)) } : NO_RECORD;
}

type Weighed = { label: string; bytes: number };

/**
 * Files and texts to add: each must be able to reach the session, and each
 * file must read from its workspace. Those not pinned yet, weighed, and all
 * of them as they are stored (a file by its path in the workspace).
 */
async function weighDelivered(
  ctx: PinContext,
  entry: SessionEntry,
  asked: readonly DeliveredItem[],
): Promise<{ ok: true; fresh: Weighed[]; items: DeliveredItem[] } | PinsRefusal> {
  const refused = deliveryRefusal(ctx.cfg, ctx.sessionKey, entry);
  if (refused) {
    return { ok: false, message: refused };
  }
  const placed = placeFilePins(ctx, entry, asked);
  if (!placed.ok) {
    return placed;
  }
  const { items } = placed;
  const badPath = items.find((item) => item.kind === "file" && pinnedPathRefusal(item.value));
  if (badPath) {
    return { ok: false, message: `${JSON.stringify(badPath.value.slice(0, 80))} ${pinnedPathRefusal(badPath.value)}.` };
  }
  const files = items.filter((item) => item.kind === "file").map((item) => item.value);
  const checked =
    files.length > 0
      ? await checkPinnedFiles({
          cfg: ctx.cfg,
          sessionKey: ctx.sessionKey,
          pins: files,
          spawnedWorkspaceDir: entry.spawnedWorkspaceDir,
        })
      : { ok: true as const, bytes: new Map<string, number>() };
  if (!checked.ok) {
    return checked;
  }
  const held = readSessionPins(entry);
  return {
    ok: true,
    items,
    fresh: items
      .filter((item) => !held.some((pin) => samePin(pin, item)))
      .map((item) => ({
        label: item.kind === "file" ? item.value : "the new text",
        bytes: item.kind === "file" ? (checked.bytes.get(item.value) ?? 0) : Buffer.byteLength(item.value, "utf8"),
      })),
  };
}

type SkillAddItem = {
  name: string;
  triggers?: PinTrigger[];
  updateTriggers?: boolean;
};

/**
 * Add files, texts and skills as one add: what `pins add` and `teammate`
 * start share. Those not pinned yet are judged together with every file,
 * text and skill the session holds, by count and by size, here and only on
 * add (operator, 2026-11-10); a pin already in place is never judged again.
 */
async function addCounted(
  ctx: PinContext,
  entry: SessionEntry,
  items: readonly DeliveredItem[],
  skillItems: readonly SkillAddItem[],
  atStart = false,
): Promise<{ ok: true; pins: SessionPin[]; fresh: number; updated: number; warning?: string } | PinsRefusal> {
  const weighed =
    items.length > 0
      ? await weighDelivered(ctx, entry, items)
      : { ok: true as const, fresh: [], items: [] as DeliveredItem[] };
  if (!weighed.ok) {
    return weighed;
  }
  const skills: Array<{ name: string; size: PinSize; triggers?: PinTrigger[]; updateTriggers?: boolean }> = [];
  for (const requested of skillItems) {
    const skill = await resolveSkillPin(ctx, entry, requested.name);
    if (!skill.ok) {
      return skill;
    }
    // A retired name and its successor in one start are one skill.
    if (!skills.some((held) => held.name === skill.name)) {
      skills.push({
        ...skill,
        ...(requested.triggers !== undefined ? { triggers: requested.triggers } : {}),
        ...(requested.updateTriggers ? { updateTriggers: true } : {}),
      });
    }
  }
  // What the session holds, as the names that answer now: a retired name held is its successor.
  const held = await heldSkillNames(ctx, entry);
  const heldNow = new Set(held.values());
  const fresh = [...weighed.fresh, ...skills.filter((skill) => !heldNow.has(skill.name)).map((skill) => skill.size)];
  // The operator adds through the gateway (the Pinned items tab), and is advised in its own words.
  const advise = atStart ? "start" : "operator" in ctx.pinnedBy ? "operator" : "agent";
  const verdict = fresh.length > 0 ? pinsSizeVerdict([...(await heldSizes(ctx, entry)), ...fresh], advise) : undefined;
  if (verdict && !verdict.ok) {
    return verdict;
  }
  const written =
    items.length > 0
      ? await writeDeliveredPins(ctx, weighed.items)
      : { ok: true as const, added: [], existing: [], updated: [] };
  if (!written.ok) {
    return written;
  }
  const pins = [...written.added, ...written.updated, ...written.existing];
  let updatedCount = written.updated.length;
  for (const skill of skills) {
    const replaces = [...held].filter(([name, now]) => now === skill.name && name !== now).map(([name]) => name);
    const loaded = await loadSkillPin(ctx, skill.name, replaces, {
      ...(skill.triggers !== undefined ? { triggers: skill.triggers } : {}),
      ...(skill.updateTriggers ? { updateTriggers: true } : {}),
    });
    if (!loaded.ok) {
      return loaded;
    }
    if (loaded.alreadyPinned && skill.updateTriggers) {
      updatedCount += 1;
    }
    pins.push(loaded.pin);
  }
  return {
    ok: true,
    pins,
    fresh: fresh.length,
    updated: updatedCount,
    ...(verdict?.warning ? { warning: verdict.warning } : {}),
  };
}

export type PinInput = { kind: PinKind; value: string; triggers?: PinTrigger[] };

export type PinAdded = {
  ok: true;
  /** The pin, for a file, a text or a skill. */
  pin?: PinRow;
  alreadyPinned?: true;
  /** For a tool: what is now loaded, what could not be and why, and what the caller's own run attaches now. */
  attached?: string[];
  refused?: Array<{ name: string; reason: string }>;
  addedToolNames?: string[];
  warning?: string;
  note: string;
} & PinsState;

/** Add one pin: a file, a text, a skill or a tool. */
export function addPin(ctx: PinContext, input: PinInput): Promise<PinAdded | PinsRefusal> {
  return onePinChangeAtATime(ctx.sessionKey, () => addPinNow(ctx, input));
}

async function addPinNow(ctx: PinContext, input: PinInput): Promise<PinAdded | PinsRefusal> {
  const { kind } = input;
  const parsedTriggers = readPinTriggers(input.triggers, kind);
  if (!parsedTriggers.ok) {
    return parsedTriggers;
  }
  if (kind === "tool") {
    const result = await addToolPins(ctx, [input.value]);
    const refused = [...result.refused, ...result.dropped];
    if (result.attached.length === 0) {
      return { ok: false, message: refused.map(({ name, reason }) => `${name} was not loaded: ${reason}`).join(" ") };
    }
    return {
      ok: true,
      attached: result.attached,
      ...(refused.length > 0 ? { refused } : {}),
      ...(ctx.self && result.added.length > 0 ? { addedToolNames: result.added } : {}),
      note: ctx.self ? "Callable now, and kept for every later run." : "Loaded for its next run, and kept.",
      ...(await stateNow(ctx)),
    };
  }
  const entry = readPinTargetEntry(ctx.sessionKey);
  const read = kind === "text" ? readTextPin(input.value) : undefined;
  if (!entry || (read && !read.ok)) {
    return read && !read.ok ? read : NO_RECORD;
  }
  const triggerOpts = parsedTriggers.specified ? { triggers: parsedTriggers.triggers, updateTriggers: true } : {};
  const added =
    kind === "skill"
      ? await addCounted(ctx, entry, [], [{ name: input.value, ...triggerOpts }])
      : await addCounted(ctx, entry, [{ kind, value: read?.value ?? input.value, ...triggerOpts }], []);
  if (!added.ok) {
    return added;
  }
  const pin = added.pins[0];
  const state = await stateNow(ctx);
  const whose = ctx.self ? "your" : "its";
  return {
    ok: true,
    ...(pin ? { pin: state.pins.find((row) => row.id === pin.id) ?? rowOf(pin, ctx.pinnedBy) } : {}),
    ...(added.fresh === 0 ? { alreadyPinned: true as const } : {}),
    ...(added.warning ? { warning: added.warning } : {}),
    note:
      added.fresh === 0 && added.updated > 0
        ? "Updated the triggers on this pinned item."
        : kind !== "skill"
          ? `Given in full at the start of ${whose} next run, and again after every compaction.`
          : ctx.self
            ? "In your prompt from your next turn, or after the next compaction if this chat already holds it in full. To read it now, use skills_load."
            : "In its prompt from its next turn.",
    ...state,
  };
}

/** Update the triggers on an existing file, text or skill pin by id. */
export function updatePinTriggers(
  ctx: PinContext,
  id: string,
  rawTriggers: unknown,
): Promise<PinTriggersUpdated | PinsRefusal> {
  return onePinChangeAtATime(ctx.sessionKey, () => updatePinTriggersNow(ctx, id, rawTriggers));
}

type PinTriggersUpdated = { ok: true; pin: PinRow; note: string } & PinsState;

async function updatePinTriggersNow(
  ctx: PinContext,
  id: string,
  rawTriggers: unknown,
): Promise<PinTriggersUpdated | PinsRefusal> {
  const notFound: PinsRefusal = {
    ok: false,
    message: `No pin on this session has the id ${JSON.stringify(id)}. List them with pins(action=list).`,
  };
  const entry = readPinTargetEntry(ctx.sessionKey);
  const colon = id.indexOf(":");
  const kind = id.slice(0, colon) as PinKind;
  if (!entry || colon < 1 || !["file", "text", "skill", "tool"].includes(kind)) {
    return notFound;
  }
  const parsedTriggers = readPinTriggers(rawTriggers, kind);
  if (!parsedTriggers.ok) {
    return parsedTriggers;
  }
  const triggers = parsedTriggers.specified ? parsedTriggers.triggers : [];
  if (kind === "tool") {
    return { ok: false, message: "Tools cannot carry triggers: only files, texts and skills can have triggers." };
  }
  const updated =
    kind === "skill"
      ? await updateLoadedSkillPinTriggers(ctx, entry, id.slice(colon + 1), triggers)
      : await updateDeliveredPinTriggers(ctx, id, triggers);
  if (!updated) {
    return notFound;
  }
  if ("ok" in updated) {
    return updated;
  }
  const state = await stateNow(ctx);
  return {
    ok: true,
    pin: state.pins.find((row) => row.id === updated.pin.id) ?? rowOf(updated.pin, ctx.pinnedBy),
    note: triggers.length > 0 ? `Updated triggers (${triggers.join(", ")}).` : "Cleared triggers on this pinned item.",
    ...state,
  };
}

/** Resolve any triggers attached to a hand-over item at session start. */
function handOverTriggersFor(
  handOver: SessionHandOver,
  kind: "file" | "text" | "skill",
  value: string,
): PinTrigger[] | undefined {
  const matches = (entries: readonly string[] | undefined) =>
    Boolean(entries?.some((target) => target === value || target === `${kind}:${value}`));
  const triggers: PinTrigger[] = [];
  if (matches(handOver.preCompactionPins)) {
    triggers.push("pre-compaction");
  }
  if (matches(handOver.postCompactionPins)) {
    triggers.push("post-compaction");
  }
  return triggers.length > 0 ? triggers : undefined;
}

/**
 * What `teammate` start hands a session it creates, all pinned before its
 * first model call, its files, texts and skills judged as one add. A file
 * that cannot be read, a skill that does not resolve, a tool named on its
 * own that cannot be loaded, or more files, texts and skills than the limits
 * allow fail the start; a toolset's tools outside the agent's policy are left
 * out and named, as `tools_load` leaves them out.
 */
export async function pinHandOver(
  ctx: PinContext,
  handOver: SessionHandOver,
): Promise<{ ok: true; warning?: string; toolsNotLoaded?: Array<{ name: string; reason: string }> } | PinsRefusal> {
  const entry = readPinTargetEntry(ctx.sessionKey);
  if (!entry) {
    return NO_RECORD;
  }
  const items: DeliveredItem[] = [
    ...(handOver.pinnedFiles ?? []).map((value) => {
      const triggers = handOverTriggersFor(handOver, "file", value);
      return { kind: "file" as const, value, ...(triggers ? { triggers } : {}) };
    }),
    ...(handOver.pinnedText ?? []).map((value) => {
      const triggers = handOverTriggersFor(handOver, "text", value);
      return { kind: "text" as const, value, ...(triggers ? { triggers } : {}) };
    }),
  ];
  const skills: SkillAddItem[] = (handOver.skills ?? []).map((name) => {
    const triggers = handOverTriggersFor(handOver, "skill", name);
    return { name, ...(triggers ? { triggers } : {}) };
  });
  const added = await addCounted(ctx, entry, items, skills, true);
  if (!added.ok) {
    return added;
  }
  const tools = handOver.tools ? await addToolPins(ctx, handOver.tools) : undefined;
  if (tools && tools.refused.length > 0) {
    return {
      ok: false,
      message: `tools: ${tools.refused.map(({ name, reason }) => `${name} was not loaded: ${reason}`).join(" ")}`,
    };
  }
  return {
    ok: true,
    ...(added.warning ? { warning: added.warning } : {}),
    ...(tools && tools.dropped.length > 0 ? { toolsNotLoaded: tools.dropped } : {}),
  };
}

/** A pin a session taking over a position did not get from its last holder, and why. */
export type PinNotCarried = { kind: PinKind; value: string; reason: string };

/** Add one of a holder's pins to the session `ctx` names: whether it is new there, or why it could not be added. */
async function addInherited(ctx: PinContext, pin: Listed): Promise<{ fresh: boolean; warning?: string } | PinsRefusal> {
  if (pin.kind === "tool") {
    const tools = await addToolPins(ctx, [pin.value]);
    if (tools.attached.length === 0) {
      return { ok: false, message: [...tools.refused, ...tools.dropped][0]?.reason ?? "it could not be loaded" };
    }
    return { fresh: tools.added.length > 0 };
  }
  const entry = readPinTargetEntry(ctx.sessionKey);
  if (!entry) {
    return NO_RECORD;
  }
  const triggers = pin.triggers && pin.triggers.length > 0 ? pin.triggers : undefined;
  const added =
    pin.kind === "skill"
      ? await addCounted(ctx, entry, [], [{ name: pin.value, ...(triggers ? { triggers } : {}) }])
      : await addCounted(ctx, entry, [{ kind: pin.kind, value: pin.value, ...(triggers ? { triggers } : {}) }], []);
  return added.ok ? { fresh: added.fresh > 0, ...(added.warning ? { warning: added.warning } : {}) } : added;
}

/**
 * Give a session that takes a position over the pins its last holder had
 * (Frank, 2026-11-17), after the start's own hand-over, so the start's own
 * win: one it pinned already keeps its record and is not counted, and the
 * size and count limits meet the start's first. Each is added on its own, as
 * its pinner's and from when it was pinned, through the add every pin takes,
 * so one that cannot be added now (a file not in the new session's workspace,
 * a skill or tool its agent cannot have, a limit, a read that fails) is named
 * and the rest still come. A skill or tool the holder loaded itself is
 * recorded as pinned by the holder. Never refuses the start.
 */
export async function pinInherited(
  ctx: PinContext,
  holder: { entry: SessionEntry; pinner: PinnedBy },
): Promise<{ carried: number; notCarried: PinNotCarried[]; warning?: string }> {
  let carried = 0;
  let warning: string | undefined;
  const notCarried: PinNotCarried[] = [];
  for (const pin of listed(holder.entry)) {
    let added: Awaited<ReturnType<typeof addInherited>>;
    try {
      added = await addInherited({ ...ctx, pinnedBy: pin.by ?? holder.pinner, now: pin.at ?? ctx.now }, pin);
    } catch (error) {
      log.warn("an inherited pin could not be added", {
        evt: "pin-inherit-failed",
        session: ctx.sessionKey,
        kind: pin.kind,
        error: error instanceof Error ? error.message : String(error),
      });
      added = { ok: false, message: "it could not be added" };
    }
    if ("ok" in added) {
      notCarried.push({ kind: pin.kind, value: pin.value, reason: added.message });
      continue;
    }
    carried += added.fresh ? 1 : 0;
    warning = added.warning ?? warning;
  }
  log.info("pins inherited", {
    evt: "pins-inherited",
    session: ctx.sessionKey,
    carried,
    notCarried: notCarried.length,
  });
  return { carried, notCarried, ...(warning ? { warning } : {}) };
}

/** What removing a pin did, said plainly (operator, 2026-11-10: pins are reference material). */
function removedNote(ctx: PinContext, kind: string, by: PinnedBy | undefined): string {
  const said =
    kind === "tool"
      ? "The next run no longer has it; a run already going keeps it until it ends."
      : kind === "skill"
        ? "It leaves the prompt from the next turn."
        : ctx.self
          ? "It is no longer pinned and is not given again; what you have already read of it stays in your context until your next compaction."
          : "It is no longer pinned and is not given again; what that session has already read of it stays in its context until its next compaction.";
  const someoneElse =
    by && !samePinner(by, ctx.pinnedBy)
      ? ` This was pinned by ${"operator" in by ? "the operator" : (by.label ?? by.sessionKey)}; it is gone until they pin it again.`
      : "";
  return `${said}${someoneElse}`;
}

/** Remove the pin `id` names, whoever pinned it, and give the pins as they stand after. */
export function removePin(ctx: PinContext, id: string): Promise<PinRemoved | PinsRefusal> {
  return onePinChangeAtATime(ctx.sessionKey, () => removePinNow(ctx, id));
}

type PinRemoved = { ok: true; removed: Pick<SessionPin, "id" | "kind" | "value">; note: string } & PinsState;

async function removePinNow(ctx: PinContext, id: string): Promise<PinRemoved | PinsRefusal> {
  const notFound: PinsRefusal = {
    ok: false,
    message: `No pin on this session has the id ${JSON.stringify(id)}. List them with pins(action=list).`,
  };
  const colon = id.indexOf(":");
  const kind = id.slice(0, colon);
  if (!readPinTargetEntry(ctx.sessionKey) || colon < 1) {
    return notFound;
  }
  const removed =
    kind === "skill" || kind === "tool"
      ? await removeLoadedPin(ctx, kind, id.slice(colon + 1))
      : await removeDeliveredPin(ctx, id);
  if (!removed) {
    return notFound;
  }
  if ("ok" in removed) {
    return removed;
  }
  const pinnerOf = (by: PinnedBy | undefined) => (!by ? undefined : "operator" in by ? "operator" : by.sessionKey);
  log.info("pin removed", {
    evt: "pin-removed",
    session: ctx.sessionKey,
    id: removed.id,
    kind: removed.kind,
    pinnedBy: pinnerOf(removed.by),
    removedBy: pinnerOf(ctx.pinnedBy),
  });
  return {
    ok: true,
    removed: { id: removed.id, kind: removed.kind, value: removed.value },
    note: removedNote(ctx, removed.kind, removed.by),
    ...(await stateNow(ctx)),
  };
}
