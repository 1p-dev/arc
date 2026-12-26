// providers.retarget (router plan B-7): one chat's session entry. Pure, so the
// dry run and the write run the same rewrite; the write re-derives it from
// the entry as it is under the store's lock, so a change made in between is
// the one moved.
//
// - The pin: `providerOverride` (and a `from/model` `modelOverride` with no
//   provider beside it).
// - Its account: `authProfileOverride` maps to the target's account, or is
//   cleared with its source and count, so a moved chat never keeps an account
//   of the old connection.
// - `modelProvider`: the last run's provider, which `resolveSessionModelRef`
//   prefers (manual compaction, reset), and `usageModelProvider` beside it.
// - `autoModelChoice.model`: Auto's choice kept for the chat.
// - `harnessAccounts[from]`: a harness session's sticky account on `from`,
//   dropped.

import { splitTrailingThinkingLevel } from "../../../canon/chain-entry.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { splitTrailingAuthProfile } from "../../model-ref-profile.js";
import { mapProfileId, namesProfile, retargetModelRef, sameProvider, type RetargetIds } from "./refs.js";
import type { RetargetReference } from "./types.js";

export type SessionEntryRetarget = { next: SessionEntry; references: RetargetReference[] };

/** A pinned model's parts, its thinking level left off: `model@account[high]` names `account`. */
export function pinnedModelParts(modelOverride: string | undefined): { model: string; profile?: string } {
  return splitTrailingAuthProfile(splitTrailingThinkingLevel(modelOverride ?? "").ref);
}

export function retargetSessionEntry(
  ids: RetargetIds,
  entry: SessionEntry,
  where: string,
): SessionEntryRetarget | undefined {
  const next: SessionEntry = { ...entry };
  const references: RetargetReference[] = [];
  const note = (kind: RetargetReference["kind"], field: string, before: string, after: string | null) =>
    references.push({ kind, where: `${where} ${field}`, before, after });

  if (ids.accountsOnly) {
    return accountReferences(ids, entry, where);
  }

  const provider = entry.providerOverride?.trim();
  if (provider && sameProvider(provider, ids.from)) {
    next.providerOverride = ids.to;
    note("chat-pin", "providerOverride", provider, ids.to);
  } else if (!provider && entry.modelOverride) {
    const moved = retargetModelRef(ids, entry.modelOverride);
    if (moved !== undefined) {
      next.modelOverride = moved;
      note("chat-pin", "modelOverride", entry.modelOverride, moved);
    }
  }

  // A check that also counts accounts stored under another provider (a router's synced accounts): a model pinned with
  // one of them beside its upstream provider (`anthropic` + `model@anthropic:via:cliproxy:a2`) depends on it too.
  if (ids.accounts && provider && !sameProvider(provider, ids.from) && entry.modelOverride) {
    const pinnedAccount = pinnedModelParts(entry.modelOverride).profile;
    if (pinnedAccount && ids.accounts.has(pinnedAccount)) {
      note("chat-pin", "modelOverride", entry.modelOverride, null);
    }
  }

  const account = entry.authProfileOverride?.trim();
  if (account && namesProfile(ids, account)) {
    const mapped = mapProfileId(ids, account);
    if (mapped) {
      next.authProfileOverride = mapped;
    } else {
      delete next.authProfileOverride;
      delete next.authProfileOverrideSource;
      delete next.authProfileOverrideCompactionCount;
    }
    note("chat-account", "authProfileOverride", account, mapped ?? null);
  }

  for (const field of ["modelProvider", "usageModelProvider"] as const) {
    const value = entry[field];
    if (typeof value === "string" && sameProvider(value, ids.from)) {
      next[field] = ids.to;
      note("chat-last-model", field, value, ids.to);
    }
  }

  const auto = entry.autoModelChoice;
  if (auto && typeof auto.model === "string") {
    const moved = retargetModelRef(ids, auto.model);
    if (moved !== undefined) {
      next.autoModelChoice = { ...auto, model: moved };
      note("chat-auto-choice", "autoModelChoice.model", auto.model, moved);
    }
  }

  if (entry.harnessAccounts) {
    // A check also counts a pin on one of `ids.accounts`, whichever provider it is kept under.
    const pins = entry.harnessAccounts;
    const keys = Object.keys(pins).filter(
      (key) => sameProvider(key, ids.from) || ids.accounts?.has(pins[key]?.profileId ?? "") === true,
    );
    if (keys.length > 0) {
      const accounts = { ...entry.harnessAccounts };
      for (const key of keys) {
        note("chat-harness-account", `harnessAccounts[${key}]`, accounts[key]?.profileId ?? key, null);
        delete accounts[key];
      }
      next.harnessAccounts = accounts;
    }
  }

  return references.length > 0 ? { next, references } : undefined;
}

/**
 * A chat pinned by its owner (`user`), as account placement reads it: a pin stored before the source was recorded and
 * never moved by a compaction counts as the owner's (`place-session-account.ts`).
 */
export function isOwnerAccountPin(entry: SessionEntry): boolean {
  if (!entry.authProfileOverride?.trim()) {
    return false;
  }
  const source = entry.authProfileOverrideSource;
  return source === "user" || (source === undefined && typeof entry.authProfileOverrideCompactionCount !== "number");
}

/**
 * Account mode (a check before removing `ids.accounts`): what in one chat depends on one of the accounts. Only what
 * someone chose counts: the owner's account pin and a model pinned with `@account`. The placer's own pick, Auto's
 * choice and a harness session's sticky account are placed again on the next turn as they are today, so nobody's
 * choice is lost and they are not listed. Nothing is rewritten: there is no target.
 */
const ENDED_SUBAGENT_STATUSES: ReadonlySet<string> = new Set(["done", "failed", "killed", "timeout"]);

/** A spawned chat whose run has ended for good: it takes no more turns, so nothing it pins is in use. */
export function isEndedSpawnedChat(entry: SessionEntry): boolean {
  return (
    Boolean(entry.spawnedBy?.trim()) && typeof entry.status === "string" && ENDED_SUBAGENT_STATUSES.has(entry.status)
  );
}

function accountReferences(ids: RetargetIds, entry: SessionEntry, where: string): SessionEntryRetarget | undefined {
  if (isEndedSpawnedChat(entry)) {
    return undefined;
  }
  const references: RetargetReference[] = [];
  const account = entry.authProfileOverride?.trim();
  if (account && namesProfile(ids, account) && isOwnerAccountPin(entry)) {
    references.push({ kind: "chat-account", where: `${where} authProfileOverride`, before: account, after: null });
  }
  const pinned = entry.modelOverride?.trim();
  const pinnedAccount = pinnedModelParts(pinned).profile;
  if (pinned && pinnedAccount && namesProfile(ids, pinnedAccount)) {
    references.push({ kind: "chat-pin", where: `${where} modelOverride`, before: pinned, after: null });
  }
  return references.length > 0 ? { next: entry, references } : undefined;
}
