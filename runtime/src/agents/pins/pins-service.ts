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
 * keeps one store, and a pin records only who and when beside it.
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
  pinsSizeVerdict,
  readSessionPins,
  readTextPin,
  samePinner,
  type SessionPin,
} from "../../sessions/session-pins.js";
import {
  deliveredSizes,
  deliveryRefusal,
  type DeliveredItem,
  isPinnedAlready,
  type PinSize,
  removeDeliveredPin,
  writeDeliveredPins,
} from "./pins-files.js";
import { addSkillPin, addToolPins, removeLoadedPin } from "./pins-loaded.js";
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
  title?: string;
  value: string;
  bytes?: number;
  unreadable?: string;
  pinnedBy: "you" | "operator" | "loaded" | { sessionKey: string; label?: string };
  pinnedAt: string | null;
};

/** The session's pins as they stand: the rows `list` gives, and the files' and texts' total. */
export type PinsState = { pins: PinRow[]; fileAndTextBytes: number };

/** A pin, or a skill or tool a loader holds with no pin record: the session loaded it itself. */
type Listed = Pick<SessionPin, "id" | "kind" | "value" | "title"> & Partial<Pick<SessionPin, "by" | "at">>;

function rowOf(pin: Listed, actor: PinnedBy, size?: PinSize, whole = false): PinRow {
  const value = pin.kind === "text" && !whole && pin.value.length > 200 ? `${pin.value.slice(0, 200)}...` : pin.value;
  const by = pin.by;
  return {
    id: pin.id,
    kind: pin.kind,
    ...(pin.title ? { title: pin.title } : {}),
    value,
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

async function stateOf(ctx: PinContext, entry: SessionEntry): Promise<{ state: PinsState; rows: Map<string, PinRow> }> {
  const sizes = new Map((await deliveredSizes(ctx.cfg, ctx.sessionKey, entry)).map((size) => [size.id, size]));
  const pins = listed(entry).map((pin) => rowOf(pin, ctx.pinnedBy, sizes.get(pin.id)));
  const fileAndTextBytes = [...sizes.values()].reduce((sum, size) => sum + size.bytes, 0);
  return { state: { pins, fileAndTextBytes }, rows: new Map(pins.map((row) => [row.id, row])) };
}

const NO_RECORD: PinsRefusal = { ok: false, message: "The session has no stored record yet." };

async function stateNow(ctx: PinContext): Promise<PinsState> {
  const entry = readPinTargetEntry(ctx.sessionKey);
  return entry ? (await stateOf(ctx, entry)).state : { pins: [], fileAndTextBytes: 0 };
}

/** The session's pins, or the one `id` names with a text in full. Enforces nothing. */
export async function listPins(
  ctx: PinContext,
  id?: string,
): Promise<({ ok: true; pin?: PinRow } & PinsState) | PinsRefusal> {
  const entry = readPinTargetEntry(ctx.sessionKey);
  if (!entry) {
    return NO_RECORD;
  }
  const { state } = await stateOf(ctx, entry);
  if (id === undefined) {
    return { ok: true, ...state };
  }
  const pin = listed(entry).find((held) => held.id === id);
  if (!pin) {
    return { ok: false, message: `No pin on this session has the id ${JSON.stringify(id)}.` };
  }
  const size = state.pins.find((row) => row.id === id);
  return {
    ok: true,
    ...state,
    pin: { ...rowOf(pin, ctx.pinnedBy, undefined, true), ...(size?.bytes !== undefined ? { bytes: size.bytes } : {}) },
  };
}

/**
 * Pin files and texts. Every file must read from the session's workspace,
 * and the size check runs here, only here (operator, 2026-11-10): the files
 * and texts together after the add are refused past 150 KB and warned past
 * 64 KB. A pin already in place is never judged again.
 */
async function addDelivered(
  ctx: PinContext,
  items: readonly DeliveredItem[],
): Promise<{ ok: true; added: SessionPin[]; existing: SessionPin[]; warning?: string } | PinsRefusal> {
  const entry = readPinTargetEntry(ctx.sessionKey);
  if (!entry) {
    return NO_RECORD;
  }
  const refused = deliveryRefusal(ctx.cfg, ctx.sessionKey, entry);
  if (refused) {
    return { ok: false, message: refused };
  }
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
  const fresh = items.filter((item) => !isPinnedAlready(readSessionPins(entry), item));
  let warning: string | undefined;
  if (fresh.length > 0) {
    const verdict = pinsSizeVerdict([
      ...(await deliveredSizes(ctx.cfg, ctx.sessionKey, entry)),
      ...fresh.map((item) => ({
        label: item.kind === "file" ? item.value : item.title ? `text ${JSON.stringify(item.title)}` : "the new text",
        bytes: item.kind === "file" ? (checked.bytes.get(item.value) ?? 0) : Buffer.byteLength(item.value, "utf8"),
      })),
    ]);
    if (!verdict.ok) {
      return verdict;
    }
    warning = verdict.warning;
  }
  const written = await writeDeliveredPins(ctx, items);
  return written.ok ? { ...written, ...(warning ? { warning } : {}) } : written;
}

export type PinInput = { kind: PinKind; value: string; title?: string };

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
export async function addPin(ctx: PinContext, input: PinInput): Promise<PinAdded | PinsRefusal> {
  const whose = ctx.self ? "your" : "its";
  if (input.kind === "tool") {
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
  if (input.kind === "skill") {
    const result = await addSkillPin(ctx, input.value);
    if (!result.ok) {
      return result;
    }
    return {
      ok: true,
      pin: rowOf(result.pin, ctx.pinnedBy),
      ...(result.alreadyPinned ? { alreadyPinned: true as const } : {}),
      note: ctx.self
        ? "In your prompt from your next turn; to read it now, use skills_load."
        : "In its prompt from its next turn.",
      ...(await stateNow(ctx)),
    };
  }
  const read = input.kind === "text" ? readTextPin(input.value, input.title) : undefined;
  if (read && !read.ok) {
    return read;
  }
  const item: DeliveredItem = read?.ok
    ? { kind: "text", value: read.value, ...(read.title ? { title: read.title } : {}) }
    : { kind: "file", value: input.value };
  const result = await addDelivered(ctx, [item]);
  if (!result.ok) {
    return result;
  }
  const pin = result.added[0] ?? result.existing[0];
  const state = await stateNow(ctx);
  return {
    ok: true,
    ...(pin ? { pin: state.pins.find((row) => row.id === pin.id) ?? rowOf(pin, ctx.pinnedBy) } : {}),
    ...(result.added.length === 0 ? { alreadyPinned: true as const } : {}),
    ...(result.warning ? { warning: result.warning } : {}),
    note: `Given in full at the start of ${whose} next run, and again after every compaction.`,
    ...state,
  };
}

/**
 * What `teammate` start hands a session it creates, all pinned before its
 * first model call. A file that cannot be read, a skill that does not
 * resolve, a tool named on its own that cannot be loaded, or files and texts
 * past the size limit fail the start; a toolset's tools outside the agent's
 * policy are left out and named, as `tools_load` leaves them out.
 */
export async function pinHandOver(
  ctx: PinContext,
  handOver: SessionHandOver,
): Promise<{ ok: true; warning?: string; toolsNotLoaded?: Array<{ name: string; reason: string }> } | PinsRefusal> {
  const items: DeliveredItem[] = [
    ...(handOver.pinnedFiles ?? []).map((value) => ({ kind: "file" as const, value })),
    ...(handOver.pinnedText ?? []).map(({ text, title }) => ({
      kind: "text" as const,
      value: text,
      ...(title ? { title } : {}),
    })),
  ];
  const delivered = items.length > 0 ? await addDelivered(ctx, items) : undefined;
  if (delivered && !delivered.ok) {
    return delivered;
  }
  for (const name of handOver.skills ?? []) {
    const pinned = await addSkillPin(ctx, name);
    if (!pinned.ok) {
      return { ok: false, message: `skills: ${pinned.message}` };
    }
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
    ...(delivered?.warning ? { warning: delivered.warning } : {}),
    ...(tools && tools.dropped.length > 0 ? { toolsNotLoaded: tools.dropped } : {}),
  };
}

/** What removing a pin did, said plainly (operator, 2026-11-10: pins are reference material, and whoever removes one tells the session). */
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
  const tell = ctx.self
    ? ""
    : ` Tell ${readPinTargetEntry(ctx.sessionKey)?.label ?? "that session"} it is no longer pinned.`;
  return `${said}${someoneElse}${tell}`;
}

/** Remove the pin `id` names, whoever pinned it, and give the pins as they stand after. */
export async function removePin(
  ctx: PinContext,
  id: string,
): Promise<({ ok: true; removed: Pick<SessionPin, "id" | "kind" | "value">; note: string } & PinsState) | PinsRefusal> {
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
