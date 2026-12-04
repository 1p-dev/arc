// A full restore's staged providers.db keeps the target's own Player One AI plan marker (A-1201-11, trust review of
// #774, P2-2): `backup/apply-instance.ts` calls `keepTargetProviderMetaKey` on the staged copy before it moves it in.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeProvidersStore,
  getProvider,
  keepTargetProviderMetaKey,
  readProviders,
  setProvidersDbPathForTests,
  upsertProvider,
  type ProviderRecord,
  type ProviderWriteSource,
} from "./store.js";

const ID = "player-one-provider";

describe("keepTargetProviderMetaKey", () => {
  let root: string;
  let live: string;
  let staged: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-restore-meta-"));
    live = path.join(root, "live", "providers.db");
    staged = path.join(root, "staged", "providers.db");
    fs.mkdirSync(path.dirname(live));
    fs.mkdirSync(path.dirname(staged));
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(
    file: string,
    rows: Array<Omit<ProviderRecord, "position">>,
    by: ProviderWriteSource = "plan-check",
  ): void {
    setProvidersDbPathForTests(file);
    for (const row of rows) {
      upsertProvider(row, by);
    }
    closeProvidersStore();
  }

  function read(file: string, id: string): ProviderRecord | undefined {
    setProvidersDbPathForTests(file);
    const row = getProvider(id);
    closeProvidersStore();
    return row;
  }

  const row = (meta: Record<string, unknown>) => ({ id: ID, type: ID, enabled: true, discovery: false, meta });

  it("puts the target's marker in place of the source's and keeps the row's other meta", () => {
    write(live, [row({ planCheck: { at: 1, outcome: "ok", trigger: "claim", okRevision: 7 } })]);
    write(staged, [
      row({
        label: "source",
        planCheck: { at: 2, outcome: "ok", trigger: "nudge", okRevision: 99, removedPlanIds: ["x"] },
      }),
    ]);
    keepTargetProviderMetaKey(staged, live, ID, "planCheck");
    expect(read(staged, ID)?.meta).toEqual({
      label: "source",
      planCheck: { at: 1, outcome: "ok", trigger: "claim", okRevision: 7 },
    });
  });

  it("drops the source's marker when the target has none", () => {
    write(staged, [row({ label: "source", planCheck: { at: 2, outcome: "none", trigger: "claim" } })]);
    keepTargetProviderMetaKey(staged, live, ID, "planCheck");
    expect(read(staged, ID)?.meta).toEqual({ label: "source" });
    write(staged, [row({ planCheck: { at: 2, outcome: "none", trigger: "claim" } })]);
    keepTargetProviderMetaKey(staged, live, ID, "planCheck");
    expect(read(staged, ID)?.meta).toBeUndefined();
  });

  it("adds the target's marker row when the source had none, and leaves the source's other rows", () => {
    write(live, [row({ planCheck: { at: 1, outcome: "ok", trigger: "claim", removedPlanIds: ["trial"] } })]);
    write(staged, [{ id: "openai", type: "openai", enabled: true, discovery: false }], "connect");
    keepTargetProviderMetaKey(staged, live, ID, "planCheck");
    setProvidersDbPathForTests(staged);
    const rows = readProviders();
    closeProvidersStore();
    expect(rows.map((r) => [r.id, r.updatedBy])).toEqual([
      ["openai", "connect"],
      [ID, "plan-check"],
    ]);
    expect(rows[1]?.meta).toEqual({ planCheck: { at: 1, outcome: "ok", trigger: "claim", removedPlanIds: ["trial"] } });
  });

  it("writes into a staged copy from before the store recorded who wrote a row", () => {
    write(live, [row({ planCheck: { at: 1, outcome: "ok", trigger: "claim" } })]);
    const old = new DatabaseSync(staged);
    old.exec(`CREATE TABLE providers (id TEXT PRIMARY KEY, type TEXT NOT NULL, base_url TEXT, api TEXT,
      enabled INTEGER NOT NULL DEFAULT 1, discovery INTEGER NOT NULL DEFAULT 0, meta_json TEXT,
      position INTEGER NOT NULL DEFAULT 0)`);
    old.close();
    keepTargetProviderMetaKey(staged, live, ID, "planCheck");
    const check = new DatabaseSync(staged, { readOnly: true });
    const stored = check.prepare(`SELECT id, meta_json FROM providers`).all();
    check.close();
    expect(stored).toEqual([
      { id: ID, meta_json: JSON.stringify({ planCheck: { at: 1, outcome: "ok", trigger: "claim" } }) },
    ]);
  });

  it("does nothing to a staged copy with no providers table", () => {
    write(live, [row({ planCheck: { at: 1, outcome: "ok", trigger: "claim" } })]);
    new DatabaseSync(staged).close();
    keepTargetProviderMetaKey(staged, live, ID, "planCheck");
    const check = new DatabaseSync(staged, { readOnly: true });
    expect(check.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all()).toEqual([]);
    check.close();
  });
});
