/**
 * The take-over's last step (`label-takeover.ts` decides it): the label passes
 * from the ended holder to the new session, with what moves with it, the
 * holder's open todo items and the records of the wakes and the messages its
 * halt removed, under the store's lock, after everything is checked again there.
 *
 * A replacement may be another agent (Frank, 2026-11-17), whose sessions are in
 * another store. Then both stores are locked, the holder's outside the new
 * session's, and the new row is written first, so a holder write that fails
 * leaves the holder as it was and the start's rollback removes the new
 * session. Claims across stores run one at a time, so two of them never take
 * the same two locks in the opposite order.
 */
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveGatewaySessionStoreTarget } from "../../gateway/session-utils.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { takeOpenTodoLists, takeOpenTodos } from "../../sessions/todos.js";
import type { HaltedInput } from "../halted-inputs.js";
import type { HaltedWake } from "../session-wakes.js";
import { beingHalted, holderHasEnded, holderRunLive } from "./label-holder.js";
import { type LabelTakeoverDeps, labelTakeoverDeps, type PlannedLabelTakeover } from "./label-takeover.js";

const log = createSubsystemLogger("agents/team-chat");

type ClaimOutcome = "raced" | "taken" | "halting" | "store-error";

/**
 * The holder's row once the position has passed on: its label moved, and no
 * division led, since the new session was created leading them (`position`).
 * Its team and role stay, as a member of the division it once led.
 */
function holderAfterTakeover(holder: SessionEntry, movedTo: string): SessionEntry {
  const { arcTeamsLed: _led, ...rest } = holder;
  return { ...rest, label: movedTo };
}

/**
 * What the claim passed on beside the label: how many open todo items moved,
 * the wakes the holder's halt removed, taken off its row to be set again for
 * the new session, and the messages its halt dropped, taken off it to be
 * delivered to the new session (`position-takeover.ts`).
 */
export type LabelClaimed = { ok: true; todos: number; wakes: HaltedWake[]; inputs: HaltedInput[] };

const CLAIM_REFUSALS: Record<ClaimOutcome, (plan: PlannedLabelTakeover) => string> = {
  raced: (plan) =>
    `label already in use: ${plan.label}. The session holding it started again, or changed, while its label was being passed on; it keeps it. Stop it first, or choose another label.`,
  halting: (plan) => beingHalted(plan.label),
  taken: (plan) =>
    `label already in use: ${plan.label}. Another session took it, or holds ${plan.movedTo}, while it was being replaced; choose another label.`,
  "store-error": (plan) =>
    `The label ${plan.label} could not be passed on: the session store could not be read. Nothing was replaced; try again.`,
};

/** What the claim writes once every check passes: both rows, and what moved. */
type PassedOn = {
  holderRow: SessionEntry;
  freshRow: SessionEntry;
  todos: number;
  wakes: HaltedWake[];
  inputs: HaltedInput[];
};

/** Why the holder's row stops the label passing now, or undefined when it may pass. */
function holderStops(
  holder: SessionEntry | undefined,
  plan: PlannedLabelTakeover,
  holderKey: string,
  deps: LabelTakeoverDeps,
): "raced" | "halting" | undefined {
  if (
    !holder ||
    holder.label !== plan.label ||
    !holderHasEnded(holder, holderRunLive({ sessionKey: holderKey, entry: holder }, deps))
  ) {
    return "raced";
  }
  return deps.isBeingHalted(holderKey) ? "halting" : undefined;
}

/**
 * The new row and the holder's once the label passes, if it may: the new
 * session is the one created, and it leads every division the holder stops
 * leading, so a division is never left with no lead by this write.
 */
function passOn(
  holder: SessionEntry,
  fresh: SessionEntry | undefined,
  plan: PlannedLabelTakeover,
  now: number,
): PassedOn | "raced" {
  if (!fresh || fresh.label !== plan.claimLabel) {
    return "raced";
  }
  // A holder outside the tree gives its label up and nothing else.
  if (plan.mode === "release") {
    return {
      freshRow: { ...fresh, label: plan.label },
      holderRow: { ...holder, label: plan.movedTo },
      todos: 0,
      wakes: [],
      inputs: [],
    };
  }
  if (holder.arcTeamsLed?.some((team) => !fresh.arcTeamsLed?.includes(team))) {
    return "raced";
  }
  const open = takeOpenTodos(holder.todos, now);
  const named = takeOpenTodoLists(holder.todoLists, now);
  const { haltedWakes, haltedInputs, ...kept } = holder;
  return {
    freshRow: {
      ...fresh,
      label: plan.label,
      ...(open.taken ? { todos: open.taken } : {}),
      ...(named.taken ? { todoLists: named.taken } : {}),
    },
    holderRow: {
      ...holderAfterTakeover(kept, plan.movedTo),
      ...(open.kept ? { todos: open.kept } : {}),
      ...(named.kept ? { todoLists: named.kept } : {}),
    },
    todos: open.moved.length + named.moved.length,
    wakes: haltedWakes ?? [],
    inputs: haltedInputs ?? [],
  };
}

type StoreTarget = ReturnType<typeof resolveGatewaySessionStoreTarget>;

/** Does another session than `except` hold `label` in `store`? Read inside its lock; a read that throws refuses. */
function heldIn(store: StoreTarget, label: string, except: string, deps: LabelTakeoverDeps): boolean {
  return deps
    .findHolders({ agentId: resolveAgentIdFromSessionKey(store.canonicalKey), storePath: store.storePath }, label)
    .some((row) => row.sessionKey !== except);
}

/** The holder and the new session in one store: one write. */
async function claimInOneStore(
  plan: PlannedLabelTakeover,
  holderTarget: StoreTarget,
  newTarget: StoreTarget,
  deps: LabelTakeoverDeps,
): Promise<PassedOn | ClaimOutcome> {
  return await deps.updateKeys({
    storePath: holderTarget.storePath,
    caller: "team-chat:label-takeover",
    sessionKeys: [...new Set([...holderTarget.storeKeys, ...newTarget.storeKeys])],
    mutate: (store) => {
      const holder = store[holderTarget.canonicalKey];
      const stops = holderStops(holder, plan, holderTarget.canonicalKey, deps);
      if (stops || !holder) {
        return stops ?? "raced";
      }
      const passed = passOn(holder, store[newTarget.canonicalKey], plan, deps.now());
      if (passed === "raced") {
        return passed;
      }
      const except = holderTarget.canonicalKey;
      if (heldIn(holderTarget, plan.label, except, deps) || heldIn(holderTarget, plan.movedTo, except, deps)) {
        return "taken";
      }
      // The rows are written one at a time, in the map's order, so the new
      // one goes first: if the holder's write then fails, the start's
      // rollback removes the new session and the holder still has its label
      // and its items. The other way round, a failure in between would leave
      // the position empty and the items gone with the removed session.
      delete store[holderTarget.canonicalKey];
      store[newTarget.canonicalKey] = passed.freshRow;
      store[holderTarget.canonicalKey] = passed.holderRow;
      return passed;
    },
  });
}

let crossStoreClaims: Promise<unknown> = Promise.resolve();

/** Run `work` after every claim across stores queued before it. */
function serially<T>(work: () => Promise<T>): Promise<T> {
  const run = crossStoreClaims.then(work, work);
  crossStoreClaims = run.catch(() => undefined);
  return run;
}

/**
 * The holder in one agent's store and the new session in another's: the
 * holder's store locked outside the new one's, the new row written first, and
 * the holder's row only once it is, so a write that fails in between leaves
 * the holder holding its position.
 */
async function claimAcrossStores(
  plan: PlannedLabelTakeover,
  holderTarget: StoreTarget,
  newTarget: StoreTarget,
  deps: LabelTakeoverDeps,
): Promise<PassedOn | ClaimOutcome> {
  return await serially(() =>
    deps.updateKeys({
      storePath: holderTarget.storePath,
      caller: "team-chat:label-takeover",
      sessionKeys: holderTarget.storeKeys,
      mutate: async (holderStore) => {
        const holder = holderStore[holderTarget.canonicalKey];
        const stops = holderStops(holder, plan, holderTarget.canonicalKey, deps);
        if (stops || !holder) {
          return stops ?? "raced";
        }
        const except = holderTarget.canonicalKey;
        if (heldIn(holderTarget, plan.label, except, deps) || heldIn(holderTarget, plan.movedTo, except, deps)) {
          return "taken";
        }
        const passed = await deps.updateKeys({
          storePath: newTarget.storePath,
          caller: "team-chat:label-takeover",
          sessionKeys: newTarget.storeKeys,
          mutate: (newStore): PassedOn | "raced" | "halting" | "taken" => {
            // Checked again just before the write: the holder's row cannot have
            // changed, its store being locked, but its run or a halt can have
            // started while this waited for the second lock.
            const late = holderStops(holder, plan, holderTarget.canonicalKey, deps);
            if (late) {
              return late;
            }
            const outcome = passOn(holder, newStore[newTarget.canonicalKey], plan, deps.now());
            if (outcome === "raced") {
              return outcome;
            }
            if (heldIn(newTarget, plan.label, newTarget.canonicalKey, deps)) {
              return "taken";
            }
            newStore[newTarget.canonicalKey] = outcome.freshRow;
            return outcome;
          },
        });
        if (typeof passed === "string") {
          return passed;
        }
        holderStore[holderTarget.canonicalKey] = passed.holderRow;
        return passed;
      },
    }),
  );
}

/**
 * The start's last step: the new session takes the label and the holder keeps
 * `movedTo`, and stops leading the divisions the new session leads, under the
 * store's lock, after checking it all again there. The holder's open todo
 * items move with the label in the same write (Frank, 2026-11-17: what waits
 * on a position is on its holder's todo list), and the record of the wakes its
 * halt removed is taken off its row, so two starts racing for one label move
 * them once. A replacement of another agent claims across the two stores.
 * Refused, it changes nothing.
 */
export async function claimLabelFromHolder(params: {
  cfg: PlayerOneConfig;
  plan: PlannedLabelTakeover;
  newSessionKey: string;
  deps?: Partial<LabelTakeoverDeps>;
}): Promise<LabelClaimed | { ok: false; message: string }> {
  const deps = labelTakeoverDeps(params.deps);
  const { plan } = params;
  const holderTarget = resolveGatewaySessionStoreTarget({ cfg: params.cfg, key: plan.holderKey });
  const newTarget = resolveGatewaySessionStoreTarget({ cfg: params.cfg, key: params.newSessionKey });
  const acrossStores = holderTarget.storePath !== newTarget.storePath;
  const refuse = (outcome: ClaimOutcome, error?: unknown) => {
    log.info("label takeover refused when the label was claimed", {
      evt: "label-takeover-refused",
      holder: plan.holderKey,
      newSession: params.newSessionKey,
      reason: outcome,
      ...(error === undefined ? {} : { error: formatErrorMessage(error) }),
    });
    return { ok: false as const, message: CLAIM_REFUSALS[outcome](plan) };
  };
  let passed: PassedOn | ClaimOutcome;
  try {
    passed = acrossStores
      ? await claimAcrossStores(plan, holderTarget, newTarget, deps)
      : await claimInOneStore(plan, holderTarget, newTarget, deps);
  } catch (error) {
    return refuse("store-error", error);
  }
  if (typeof passed === "string") {
    return refuse(passed);
  }
  log.info("label taken over from an ended session", {
    evt: "label-takeover",
    holder: plan.holderKey,
    newSession: params.newSessionKey,
    acrossStores,
    todos: passed.todos,
    wakes: passed.wakes.length,
    inputs: passed.inputs.length,
  });
  return { ok: true, todos: passed.todos, wakes: passed.wakes, inputs: passed.inputs };
}
