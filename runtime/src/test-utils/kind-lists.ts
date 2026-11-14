import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach } from "vitest";
import { LISTED_KINDS, type ListedKind } from "../agents/routing/kind-resolver.js";
import { resetKindLists, setModelSwitch, writeKindLists } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { kindPicksFromConfig } from "../gateway/kind-lists-seed.js";

/**
 * A routing store every module instance of a test file shares, so rows placed
 * here are the rows the code under test reads: vitest's mock graphs can load
 * the store module more than once, and each instance's in-memory database is
 * its own. The file is per test process, and each call replaces every kind's
 * lists.
 */
if (!process.env.PLAYER_ONE_TEST_ROUTING_DB) {
  process.env.PLAYER_ONE_TEST_ROUTING_DB = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "kind-lists-test-")),
    "routing.db",
  );
}

// Every case starts with nothing placed: the store file outlives a case, and a row left by the one before would be read as the operator's.
beforeEach(async () => {
  await placeKindRows({});
});

/**
 * Put exactly these rows in a kind's order, in order, and nothing in the others. A row placed is the operator's word
 * for that model, as a placed row was before the order and the switches were stored apart: it is also allowed, so it
 * stays automatic although its account is kept out. Every switch of every kind is cleared first.
 */
export async function placeKindRows(rows: Partial<Record<ListedKind, string[]>>): Promise<void> {
  for (const kind of LISTED_KINDS) {
    await resetKindLists(kind);
    await writeKindLists(kind, { routable: rows[kind] ?? [], notRoutable: [] });
    for (const key of rows[kind] ?? []) {
      setModelSwitch(kind, key, "always");
    }
  }
}

/** The lists the old one-pick settings in `cfg` read into, as the upgrade seed puts them, replacing whatever was placed. */
export async function placeKindRowsFromConfig(cfg: PlayerOneConfig): Promise<void> {
  const rows: Partial<Record<ListedKind, string[]>> = {};
  for (const pick of kindPicksFromConfig(cfg)) {
    rows[pick.kind] = [...pick.keys, ...(rows[pick.kind] ?? [])];
  }
  await placeKindRows(rows);
}
