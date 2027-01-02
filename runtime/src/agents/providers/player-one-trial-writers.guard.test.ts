import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Player One Trial (D-1207, two Player One extensions): its accounts (`player-one-trial:plan-<id>`) are written only by
// the plan check (`player-one-plans.ts`) and the once-only move (`player-one-trial-move.ts`); every hand-made writer
// refuses the provider through `managedAccountsConnectionProblem` / `isManagedAccountsProvider`, with no provider id.
// Outside canon (`canon/player-one-plans.ts`) the id may appear only in the files named here, each with why. A new file
// that names it is either a new per-provider table (add it with its reason) or shared code that should ask canon.

const RUNTIME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const CANON = "src/canon/player-one-plans.ts";

const NAMES_THE_TRIAL = /["'`]player-one-trial["'`]|\bPLAYER_ONE_TRIAL_PROVIDER_ID\b/;

/** Files outside canon that name Player One Trial, each with why. */
const MAY_NAME_THE_TRIAL: Record<string, string> = {
  "src/agents/providers/known-providers.ts": "the known-providers table: Player One Trial's connection facts entry",
  "src/plugins/bundled-plugin-metadata.generated.ts":
    "generated from the bundled manifests, Player One Trial's included",
  "src/agents/providers/player-one-plans.ts": "the plan check: the one writer of plan accounts and their provider row",
  "src/agents/providers/player-one-trial-move.ts": "the once-only move of trial plan accounts off Player One Provider",
  "src/agents/providers/player-one-plan-models.ts": "the catalogue overlay: the trial's one Player One AI row",
  "src/agents/providers/player-one-plan-refusal.ts": "the run loop's plan-key refusal: the trial is the default plan",
  "src/agents/providers/player-one-plans-own-account.ts": "an own chat account removes the trial's plan accounts",
  "src/catalog/catalogue-gateway.ts": "reloads the catalogue readers after the trial's plan row changed",
  "src/web-search/player-one-trial-search.ts": "the free trial's own web search provider",
  "src/canon/provider-page-name.ts": "the pages' provider names, the trial's included: words only, writes no account",
};

/** The only files that write plan accounts to the auth store. */
const PLAN_ACCOUNT_WRITERS = [
  "src/agents/providers/player-one-plans.ts",
  "src/agents/providers/player-one-trial-move.ts",
];

const WRITES_THE_AUTH_STORE = /\b(upsertAuthProfileWithLock|updateAuthProfileStoreWithLock)\b/;
const PICKS_A_PLAN_PROVIDER = /\b(PLAYER_ONE_TRIAL_PROVIDER_ID|playerOnePlanProviderForTier)\b/;

function sourceFiles(dir = "src"): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(RUNTIME, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...sourceFiles(rel));
    } else if (entry.name.endsWith(".ts") && !/\.test(-helpers)?\.ts$|\.test-helpers\.ts$|\.d\.ts$/.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

function read(file: string): string {
  return fs.readFileSync(path.join(RUNTIME, file), "utf8");
}

describe("Player One Trial is named only in canon and its own few files", () => {
  it("canon names it", () => {
    expect(read(CANON)).toMatch(NAMES_THE_TRIAL);
  });

  it("names no other file", () => {
    const named = sourceFiles().filter(
      (file) => file !== CANON && !MAY_NAME_THE_TRIAL[file] && NAMES_THE_TRIAL.test(read(file)),
    );
    expect(named).toEqual([]);
  });

  it("names no file in the list that no longer names it", () => {
    const stale = Object.keys(MAY_NAME_THE_TRIAL).filter(
      (file) => !fs.existsSync(path.join(RUNTIME, file)) || !NAMES_THE_TRIAL.test(read(file)),
    );
    expect(stale).toEqual([]);
  });
});

describe("only the plan check and the move write plan accounts", () => {
  it("no other file writes the auth store and picks a plan provider", () => {
    const writers = sourceFiles().filter((file) => {
      const text = read(file);
      return WRITES_THE_AUTH_STORE.test(text) && PICKS_A_PLAN_PROVIDER.test(text);
    });
    const byName = (a: string, b: string) => a.localeCompare(b);
    expect([...writers].toSorted(byName)).toEqual([...PLAN_ACCOUNT_WRITERS].toSorted(byName));
  });
});
