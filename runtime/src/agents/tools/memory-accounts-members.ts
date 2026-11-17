/**
 * `memory_accounts`' member actions (memory-space-providers, section 07,
 * "What Player One does"): who holds a space, giving a level, and taking one
 * away, through the provider's own member operations with the account's key.
 * Giving a level, or raising one, is the operator's yes on a card; lowering or
 * removing is the agent's to do and is reported. Sharing is usually done on
 * the space's Members tab in the provider's own web app.
 */

import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { requireConnectedMemory } from "../../memory-providers/accounts/connected.js";
import { accountAccess, listAccountServerSpaces } from "../../memory-providers/accounts/open.js";
import { memoryMemberChange, membersOf } from "../../memory-providers/accounts/requests.js";
import type { StoredMemoryAccount } from "../../memory-providers/accounts/store.js";
import { requireStoredMemoryAccount } from "../../memory-providers/accounts/views.js";
import {
  currentLevel,
  describeMemberTarget,
  givesOrRaises,
  readMemberTarget,
  type SpaceMember,
} from "../../memory-providers/member-facts.js";
import {
  heldOf,
  SPACE_LEVEL_LABELS,
  SPACE_LEVELS,
  type SpaceHeld,
  type SpaceLevel,
} from "../../memory-providers/space-facts.js";
import { askForAccess } from "./permission-request-tool.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";

type Result = Record<string, unknown>;
const ok = (data: Result): Result => ({ status: "ok", ...data });
const err = (code: string, message: string): Result => ({ status: "error", error: code, message });

export type MembersContext = { agentId: string; sessionKey?: string; operatorDeviceTurn?: OperatorDeviceTurn };

type SpaceAt = { account: StoredMemoryAccount; space: string; label: string; held?: SpaceHeld };

/** The space a member action is about: a connected memory, or an account and a space id. */
async function spaceOf(params: Record<string, unknown>): Promise<SpaceAt> {
  if (typeof params.source === "string" && params.source.trim()) {
    const memory = requireConnectedMemory(params.source);
    return {
      account: requireStoredMemoryAccount(memory.account.id),
      space: memory.space,
      label: memory.name,
      ...(memory.held ? { held: memory.held } : {}),
    };
  }
  const space = typeof params.space === "string" ? params.space.trim() : "";
  if (!space) {
    throw new FoldSourcesError(
      "memory_space_required",
      "Name the space: source (a connected memory) or account and space.",
    );
  }
  if (space === "." || space === ".." || /[\s/\\]/u.test(space)) {
    throw new FoldSourcesError("memory_space_invalid", "space is the space's id at the provider.");
  }
  const account = requireStoredMemoryAccount(params.account);
  // What the account holds there and who pays, from the provider's own listing, for the card.
  const listed = (await listAccountServerSpaces(account.id, account).catch(() => [])).find(
    (entry) => entry.id === space,
  );
  const held = listed ? heldOf(listed) : undefined;
  return { account, space, label: listed?.title ?? space, ...(held ? { held } : {}) };
}

/** A level as a person or the provider names it: read or Viewer, contribute or Contributor, and so on. */
function readLevel(raw: unknown): SpaceLevel | undefined {
  const name = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return SPACE_LEVELS.find((level) => level === name || SPACE_LEVEL_LABELS[level].toLowerCase() === name);
}

function shown(members: readonly SpaceMember[]) {
  return members.map((member) => ({
    ...member,
    ...(member.level ? { levelLabel: SPACE_LEVEL_LABELS[member.level] } : {}),
  }));
}

/** A provider's refusal for want of Admin, with the level this account holds. */
function withHeld(error: unknown, at: SpaceAt): unknown {
  if (error instanceof FoldSourcesError && error.code === "member_needs_admin" && at.held?.level) {
    return new FoldSourcesError(
      error.code,
      `${error.message} This account holds ${SPACE_LEVEL_LABELS[at.held.level]}; Admin is needed.`,
      error.details,
    );
  }
  return error;
}

export async function listMembers(params: Record<string, unknown>): Promise<Result> {
  const at = await spaceOf(params);
  const { members } = membersOf(at.account);
  try {
    return ok({
      space: at.space,
      name: at.label,
      members: shown(await members.list(accountAccess(at.account.id, at.account), at.space)),
    });
  } catch (error) {
    throw withHeld(error, at);
  }
}

export async function setMember(ctx: MembersContext, params: Record<string, unknown>): Promise<Result> {
  const at = await spaceOf(params);
  const target = readMemberTarget(params);
  if (typeof target === "string") {
    return err("member_target_invalid", `Refused: ${target}.`);
  }
  const level = readLevel(params.level);
  if (!level) {
    return err("member_level_invalid", "level is Viewer, Contributor, Editor or Admin.");
  }
  if ("organisation" in target && level === "admin") {
    return err("member_level_invalid", "The whole organisation is never an Admin of a space; its Owners are.");
  }
  const { provider, members } = membersOf(at.account);
  const access = accountAccess(at.account.id, at.account);
  // What the target holds now decides whether this gives or raises (a card) or lowers (the agent's to do).
  // A list Fold refuses for want of a control address or of Admin is said now, not after a card that can only fail.
  const held = await members.list(access, at.space).then(
    (list) => currentLevel(list, target),
    (error: unknown) => {
      if (
        error instanceof FoldSourcesError &&
        (error.code === "fold_control_address_missing" || error.code === "member_needs_admin")
      ) {
        throw withHeld(error, at);
      }
      return undefined;
    },
  );
  if (held === level) {
    return ok({
      changed: false,
      note: `${describeMemberTarget(target)} already holds ${SPACE_LEVEL_LABELS[level]} on ${at.label}.`,
    });
  }
  if (!givesOrRaises(held, level)) {
    try {
      await members.set(access, at.space, target, level);
    } catch (error) {
      throw withHeld(error, at);
    }
    return ok({
      changed: true,
      note: `Moved ${describeMemberTarget(target)} on ${at.label} down to ${SPACE_LEVEL_LABELS[level]}${held ? `, from ${SPACE_LEVEL_LABELS[held]}` : ""}. Tell the operator you did.`,
    });
  }
  const change = memoryMemberChange({
    account: at.account,
    provider,
    space: at.space,
    spaceLabel: at.label,
    target,
    level,
    ...(at.held ? { held: at.held } : {}),
  });
  const asking = await askForAccess({
    requesterId: ctx.agentId,
    change,
    // Who pays first, so the reason's length limit never cuts it off the card.
    reason: `${change.pays} ${typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : "As you asked."}`,
    ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
    operatorDeviceTurn: ctx.operatorDeviceTurn ?? { sessionKey: ctx.sessionKey, agentId: ctx.agentId },
  });
  if (!asking.ok) {
    return err(asking.denial ? "operator_only" : "ask_refused", asking.message);
  }
  return ok({
    asked: true,
    pending: true,
    requestId: asking.requestId,
    question: asking.question,
    note: `${asking.message} Nothing changes until they answer on the card. If the person is not in the organisation yet, the answer says to invite them in 1p's console first.`,
  });
}

export async function removeMember(params: Record<string, unknown>): Promise<Result> {
  const at = await spaceOf(params);
  const target = readMemberTarget(params);
  if (typeof target === "string") {
    return err("member_target_invalid", `Refused: ${target}.`);
  }
  const { members } = membersOf(at.account);
  try {
    await members.remove(accountAccess(at.account.id, at.account), at.space, target);
  } catch (error) {
    throw withHeld(error, at);
  }
  return ok({ removed: true, note: `Took every grant on ${at.label} away from them. Tell the operator you did.` });
}
