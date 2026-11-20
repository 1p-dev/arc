/**
 * The registry rows a full restore takes from an archive (operator ruling for
 * the memory space registry lane, 2026-11-20). A full backup carries only the
 * memories connected from an account (`backup/census.ts`,
 * `MEMORY_SPACES_CARRIED`), beside their accounts; their places travel in the
 * project graph by registry id (`backup/import-connected-memories.ts`). On the
 * target each stays inactive, listed as "connect again", until it is connected
 * again from its account, which proves the space with the key there and gives
 * it an index record: its index record is the source instance's own and never
 * travels, so search never opens a dead source.
 *
 * An archive is outside the process, so every row is read as hostile
 * (AGENTS.md, "Attack what you build"): only a connected row is taken, never
 * one of the instance's own (whose `index_made` would let a delete reach an
 * index the target never made) and never over a row of another kind or of
 * another id for the same space; an account it names is kept only when that
 * account is here at the same provider; an index source only when a Fold
 * source here has that id, the account's address and the space's id; and
 * nothing it says about an index made here is believed.
 */

import type { DatabaseSync } from "node:sqlite";
import { normalizeFoldEndpointUrl } from "../context-sources/store.js";
import { readSpaceHeld } from "../memory-providers/space-facts.js";
import { isMemoryProviderId } from "../memory-providers/types.js";

/** The table a full restore's row dump names, which `backup/boot-restore.ts` hands each of its rows here for. */
export const MEMORY_SPACES_TABLE = "memory_spaces";

function text(value: unknown, max = 200): string | null {
  return typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;
}

function stamp(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now();
}

function heldJson(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  try {
    const held = readSpaceHeld(JSON.parse(value));
    return held ? JSON.stringify(held) : null;
  } catch {
    return null;
  }
}

function sameEndpoint(left: string, right: string): boolean {
  try {
    return normalizeFoldEndpointUrl(left) === normalizeFoldEndpointUrl(right);
  } catch {
    return false;
  }
}

/** The account the row may keep: one here, at the row's provider. */
function accountHere(db: DatabaseSync, account: string | null, provider: string): { id: string; url: string } | null {
  if (!account) {
    return null;
  }
  const row = db.prepare("SELECT id, provider, url FROM memory_accounts WHERE id = ?").get(account) as
    | { id: string; provider: string; url: string }
    | undefined;
  return row && row.provider === provider ? { id: row.id, url: row.url } : null;
}

/** The index source the row may keep: a Fold source here with this id, the account's address and the space's id. */
function indexSourceHere(
  db: DatabaseSync,
  sourceId: string | null,
  account: { url: string } | null,
  spaceId: string,
): string | null {
  if (!sourceId || !account) {
    return null;
  }
  const source = db.prepare("SELECT endpoint_url, fold_project_id FROM fold_sources WHERE id = ?").get(sourceId) as
    | { endpoint_url: string | null; fold_project_id: string | null }
    | undefined;
  if (!source?.endpoint_url || source.fold_project_id?.trim().toLowerCase() !== spaceId) {
    return null;
  }
  return sameEndpoint(source.endpoint_url, account.url) ? sourceId : null;
}

/**
 * The row to insert for one row of the archive's dump, or null to leave it
 * out. Every column the table has is given, so nothing the archive adds
 * reaches the table.
 */
export function admitRestoredMemorySpaceRow(
  db: DatabaseSync,
  row: Record<string, unknown>,
): Record<string, unknown> | null {
  const id = text(row.id);
  const provider = text(row.provider, 64);
  const spaceId = text(row.space_id)?.toLowerCase() ?? null;
  if (row.kind !== "connected" || !id || !provider || !isMemoryProviderId(provider) || !spaceId) {
    return null;
  }
  const sameId = db.prepare("SELECT kind FROM memory_spaces WHERE id = ?").get(id) as { kind: string } | undefined;
  if (sameId && sameId.kind !== "connected") {
    return null;
  }
  const sameSpace = db
    .prepare("SELECT id FROM memory_spaces WHERE provider = ? AND space_id = ? AND id <> ?")
    .get(provider, spaceId, id);
  if (sameSpace) {
    return null;
  }
  const account = accountHere(db, text(row.account), provider);
  return {
    id,
    kind: "connected",
    provider,
    space_id: spaceId,
    title: text(row.title),
    account: account?.id ?? null,
    held_json: heldJson(row.held_json),
    yes: row.yes === "migrated" ? "migrated" : null,
    index_source: indexSourceHere(db, text(row.index_source), account, spaceId),
    index_made: null,
    created_at: stamp(row.created_at),
    updated_at: stamp(row.updated_at),
  };
}
