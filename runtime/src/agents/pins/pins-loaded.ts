/**
 * Skill and tool pins. Each goes through its loader, so there is one store
 * for each: a skill through `loadSkill`, the write `skills_load` makes with
 * `persistent`, after the lookup `skills_load` makes, weighed as the prompt
 * gives it, since skills count towards the limits as files and texts do
 * (operator, 2026-11-10); a tool through
 * `attachTools`, `tools_load`'s gates and write, clamped to the target
 * agent's policy. The pin itself only records who and when.
 */
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import {
  loadedPinId,
  type PinnedBy,
  type PinTrigger,
  type SessionPin,
  withoutPin,
  withPin,
  withPinTriggers,
} from "../../sessions/session-pins.js";
import { loadSkill, unloadSkill } from "../../sessions/session-skill-state.js";
import { renderForceLoadedSkill } from "../prompt/skills-sections.js";
import { currentSkillName, skillNameNow } from "../skills/renamed-skills.js";
import { resolveSkillWithContext } from "../skills/resolution.js";
import { isSkillName } from "../skills/skill-name.js";
import { discoverWorkspaceSkills } from "../skills/sync.js";
import { unloadTools } from "../tools/policy/session-loaded-tools.js";
import { resolveRunWorkspaceDir } from "../workspace-run.js";
import type { PinSize } from "./pins-files.js";
import type { PinContext, PinsRefusal } from "./pins-service.js";
import { writeSessionPins } from "./pins-store.js";

/** Record who pinned a skill or a tool its loader now holds, unless a pin already says. */
async function stampLoaded(
  ctx: PinContext,
  kind: "skill" | "tool",
  names: readonly string[],
  opts?: { triggers?: PinTrigger[]; updateTriggers?: boolean },
) {
  return await writeSessionPins({
    cfg: ctx.cfg,
    sessionKey: ctx.sessionKey,
    change: (pins) =>
      names.reduce(
        (next, name) =>
          withPin(
            next,
            {
              id: loadedPinId(kind, name),
              kind,
              value: name,
              ...(kind === "skill" && opts?.triggers && opts.triggers.length > 0 ? { triggers: opts.triggers } : {}),
              by: ctx.pinnedBy,
              at: ctx.now,
            },
            kind === "skill" ? { updateTriggers: opts?.updateTriggers } : undefined,
          ).pins,
        pins,
      ),
  });
}

/** The lookup `skills_load` makes, for the target's agent in its run workspace. */
function skillContext(ctx: PinContext, entry: SessionEntry | undefined) {
  const agentId = resolveAgentIdFromSessionKey(ctx.sessionKey);
  const { workspaceDir } = resolveRunWorkspaceDir({
    workspaceDir: entry?.spawnedWorkspaceDir,
    sessionKey: ctx.sessionKey,
    agentId,
    config: ctx.cfg,
  });
  return { sessionKey: ctx.sessionKey, workspaceDir, agentId };
}

/** A skill's size: its text exactly as the prompt gives it every turn (operator, 2026-11-10). */
async function skillBytes(name: string, context: ReturnType<typeof skillContext>): Promise<number | undefined> {
  // The same lookup and options `skills_load` uses, the workspace walk as its rescue.
  const resolved = await resolveSkillWithContext(name, context, { workspaceRescue: discoverWorkspaceSkills });
  return resolved
    ? Buffer.byteLength(renderForceLoadedSkill({ name, content: resolved.content, path: resolved.skillFile }), "utf8")
    : undefined;
}

/** Every skill the session holds, with its size, in its loader's order. */
export async function skillSizes(ctx: PinContext, entry: SessionEntry): Promise<PinSize[]> {
  const context = skillContext(ctx, entry);
  return await Promise.all(
    (entry.loadedSkills ?? []).map(async (name) => ({
      id: loadedPinId("skill", name),
      label: `skill ${name}`,
      bytes: (await skillBytes(name, context)) ?? 0,
    })),
  );
}

/**
 * Each skill the session holds, by the name it is held under, with the name
 * that answers to it now (`skillNameNow`): a retired name held from before the
 * rename is its successor, as the prompt gives it.
 */
export async function heldSkillNames(ctx: PinContext, entry: SessionEntry): Promise<Map<string, string>> {
  const context = skillContext(ctx, entry);
  const resolves = async (name: string) =>
    Boolean(await resolveSkillWithContext(name, context, { workspaceRescue: discoverWorkspaceSkills }));
  const held = entry.loadedSkills ?? [];
  return new Map(await Promise.all(held.map(async (name) => [name, await skillNameNow(name, resolves)] as const)));
}

/** The skill `requested` means for the target's agent, as `skills_load` resolves it, with its size. */
export async function resolveSkillPin(
  ctx: PinContext,
  entry: SessionEntry,
  requested: string,
): Promise<{ ok: true; name: string; size: PinSize } | PinsRefusal> {
  const context = skillContext(ctx, entry);
  // A shipped skill named by its id from before a rename (the product's or its own, `RENAMED_SKILLS`) is read as
  // the id it ships under now, when nothing answers to the old one.
  for (const name of isSkillName(requested) ? new Set([requested, currentSkillName(requested)]) : []) {
    const bytes = await skillBytes(name, context);
    if (bytes !== undefined) {
      return { ok: true, name, size: { id: loadedPinId("skill", name), label: `skill ${name}`, bytes } };
    }
  }
  return {
    ok: false,
    message: `No skill named ${JSON.stringify(requested.slice(0, 80))} is visible to this session's agent. Find the name with skills_search.`,
  };
}

/**
 * Load a resolved skill as `skills_load` with `persistent` loads it, and
 * record who pinned it. `replaces` are older names the session holds it under,
 * which give way to it (`loadSkill`).
 */
export async function loadSkillPin(
  ctx: PinContext,
  name: string,
  replaces: readonly string[] = [],
  opts?: { triggers?: PinTrigger[]; updateTriggers?: boolean },
): Promise<{ ok: true; pin: SessionPin; alreadyPinned: boolean } | PinsRefusal> {
  const loaded = await loadSkill(resolveAgentIdFromSessionKey(ctx.sessionKey), ctx.sessionKey, name, replaces);
  if (loaded === "no-entry") {
    return { ok: false, message: "The session has no stored record yet." };
  }
  const id = loadedPinId("skill", name);
  const stamped = await stampLoaded(ctx, "skill", [name], opts);
  const pin = stamped.ok ? stamped.pins.find((held) => held.id === id) : undefined;
  return {
    ok: true,
    pin: pin ?? {
      id,
      kind: "skill",
      value: name,
      ...(opts?.triggers && opts.triggers.length > 0 ? { triggers: opts.triggers } : {}),
      by: ctx.pinnedBy,
      at: ctx.now,
    },
    alreadyPinned: loaded === "present",
  };
}

/** Update triggers on a currently loaded skill (recording a pin entry if it was loaded via skills_load). */
export async function updateLoadedSkillPinTriggers(
  ctx: PinContext,
  entry: SessionEntry,
  name: string,
  triggers: readonly PinTrigger[],
): Promise<{ pin: SessionPin; changed: boolean } | undefined | PinsRefusal> {
  if (!(entry.loadedSkills ?? []).includes(name)) {
    return undefined;
  }
  const id = loadedPinId("skill", name);
  let target: SessionPin | undefined;
  let changed = false;
  const written = await writeSessionPins({
    cfg: ctx.cfg,
    sessionKey: ctx.sessionKey,
    change: (pins) => {
      const existing = withPinTriggers(pins, id, triggers);
      if (existing.target) {
        target = existing.target;
        changed = existing.changed;
        return existing.changed ? existing.pins : null;
      }
      if (triggers.length === 0) {
        target = { id, kind: "skill", value: name, by: ctx.pinnedBy, at: ctx.now };
        changed = false;
        return null;
      }
      const created: SessionPin = {
        id,
        kind: "skill",
        value: name,
        triggers: [...triggers],
        by: ctx.pinnedBy,
        at: ctx.now,
      };
      target = created;
      changed = true;
      return [...pins, created];
    },
  });
  if (!written.ok) {
    return written;
  }
  return target ? { pin: target, changed } : undefined;
}

export type ToolPinResult = {
  /** Every tool now loaded for this pin: a tool, or a toolset's tools. */
  attached: string[];
  /** Of `attached`, those this pin loaded, which a live run attaches now. */
  added: string[];
  /** Names asked for directly that could not be loaded, and why. */
  refused: Array<{ name: string; reason: string }>;
  /** A toolset's tools the agent may not have: left out, as `tools_load` leaves them out. */
  dropped: Array<{ name: string; reason: string }>;
};

/**
 * Pin tools or toolsets through `tools_load`'s gates against the target's
 * agent and its policy (`search/hydrate/attach.runtime.ts`). The target's
 * runs decide the owner-only gate: a session `teammate` start creates, or one
 * the gateway names, carries the operator's authority only through its own
 * stamp (review of pins, should-fix 7).
 */
export async function addToolPins(ctx: PinContext, names: readonly string[]): Promise<ToolPinResult> {
  const { attachTools } = await import("../../search/hydrate/attach.runtime.js");
  const agentId = resolveAgentIdFromSessionKey(ctx.sessionKey);
  const result = await attachTools(
    { agentId, sessionKey: ctx.sessionKey, senderIsOwner: ctx.ownerRuns, forAnotherSession: !ctx.self },
    names,
  );
  const attached = result.attached.map((line) => line.name);
  if (attached.length > 0) {
    await stampLoaded(ctx, "tool", attached);
  }
  const line = ({ name, reason }: { name: string; reason: string }) => ({ name, reason });
  return {
    attached,
    added: attached.filter((name) => !result.alreadyPresent.includes(name)),
    refused: result.refused.filter((refusal) => !refusal.fromToolset).map(line),
    dropped: result.refused.filter((refusal) => refusal.fromToolset).map(line),
  };
}

/**
 * Unpin a skill or a tool: its loader unloads it, so it leaves the prompt or
 * the tool list from the next turn or run, and its record goes. Undefined when
 * the session has neither the name nor a record of it; `by` is absent for one
 * the session loaded itself with `skills_load` or `tools_load`.
 */
export async function removeLoadedPin(
  ctx: PinContext,
  kind: "skill" | "tool",
  name: string,
): Promise<(Pick<SessionPin, "id" | "kind" | "value"> & { by?: PinnedBy }) | undefined> {
  const agentId = resolveAgentIdFromSessionKey(ctx.sessionKey);
  const unloaded =
    kind === "skill"
      ? await unloadSkill(agentId, ctx.sessionKey, name)
      : (await unloadTools(agentId, ctx.sessionKey, [name])).length > 0;
  const id = loadedPinId(kind, name);
  let record: SessionPin | undefined;
  await writeSessionPins({
    cfg: ctx.cfg,
    sessionKey: ctx.sessionKey,
    change: (pins) => {
      const result = withoutPin(pins, id);
      record = result.removed;
      return result.pins;
    },
  });
  return record ?? (unloaded ? { id, kind, value: name } : undefined);
}
