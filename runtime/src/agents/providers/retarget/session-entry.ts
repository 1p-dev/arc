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

import type { SessionEntry } from "../../../config/sessions/types.js";
import { mapProfileId, namesProfile, retargetModelRef, sameProvider, type RetargetIds } from "./refs.js";
import type { RetargetReference } from "./types.js";

export type SessionEntryRetarget = { next: SessionEntry; references: RetargetReference[] };

export function retargetSessionEntry(
  ids: RetargetIds,
  entry: SessionEntry,
  where: string,
): SessionEntryRetarget | undefined {
  const next: SessionEntry = { ...entry };
  const references: RetargetReference[] = [];
  const note = (kind: RetargetReference["kind"], field: string, before: string, after: string | null) =>
    references.push({ kind, where: `${where} ${field}`, before, after });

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
    const keys = Object.keys(entry.harnessAccounts).filter((key) => sameProvider(key, ids.from));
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
