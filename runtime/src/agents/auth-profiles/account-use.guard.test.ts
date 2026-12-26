import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Use in Arc (T-1206; 01's lesson of 2 and 3 Dec): an account off in Arc is one reason in the one decider
// (`account-use.ts` `accountUseRefusal`), asked by the verdict, the account order and the readers that judge an account
// by itself. A new module that reads an account's place or its agent-use switch to decide whether to use the account
// would answer without it: it must ask the decider (or the verdict, or the order, which ask it), or be named here with
// why it may not.

const RUNTIME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const READS_PLACE_OR_AGENT_USE =
  /readAccountPlace\(|storedAccountPlace\(|\.accountPlace\b|\.accountKindPlaces\b|agentsMayUseAccount\(|accountAgentUse\(|\.agentUse\b/;
const ASKS_THE_DECIDER = /accountUseRefusal|accountUsableInArc|evaluateAvailability|resolveAuthProfileOrder/;

/** Readers that do not decide whether an account is used, each with why. */
const NOT_A_USE_DECISION: Record<string, string> = {
  "src/agents/auth-profiles/account-place.ts": "the place writer",
  "src/agents/auth-profiles/account-yes-upgrade.ts": "the yes upgrade: writes records",
  "src/agents/auth-profiles/adapter-sync.ts": "store plumbing: carries the maps across a sync",
  "src/agents/auth-profiles/agent-use.ts": "the agents switch's own reader, read through account-use.ts",
  "src/agents/auth-profiles/integrity.ts": "store plumbing: prunes removed accounts",
  "src/agents/auth-profiles/migrate-saved-choices.ts": "store plumbing: moves saved choices",
  "src/agents/auth-profiles/migrate-virtual-accounts.ts": "store plumbing: carries the maps forward",
  "src/agents/auth-profiles/store-sidecar.ts": "store plumbing: sidecar snapshot and stripped-store check",
  "src/agents/auth-profiles/store.ts": "store plumbing: load, merge, save",
  "src/agents/auth-profiles/upsert-with-lock.ts": "store plumbing: upsert",
  "src/agents/harness-permissions/agent-use-facts.runtime.ts":
    "the agents switch's refusal for harness turns; the account itself comes from the pool, which asks the decider",
  "src/agents/harness-permissions/drive.ts": "the agents switch's refusal, as above",
  "src/agents/harness-permissions/start.ts": "the agents switch's refusal, as above",
  "src/agents/harnesses/machine-sign-in-account.ts":
    "the machine sign-in writer: copies the computer's own agents switch onto a home's account once, when it is made; decides no use",
  "src/agents/providers/player-one-plans-own-chat.ts":
    "says on a copy whether switching chat on would end the free trial; the verdict it reads asks the decider",
  "src/agents/providers/retarget/stores.ts": "moves stored references; uses nothing",
  "src/agents/tools/providers-agent-use.ts":
    "the agent tool: reads the switch only to freeze what the operator's card shows (T-1207); decides no use",
  "src/agents/routing/kept-out-providers.ts": "judges through providerRoutability, which asks the decider",
  "src/agents/routing/router-name-entries.ts":
    "says whether an entry is written on a router's own name, from what is stored; decides no use",
  "src/agents/routing/router.ts": "reads the place only for an account the verdict already found temporarily out",
  "src/gateway/harness-pool/list.ts":
    "whether a listed key has its yes for the provider asked; the pool's walk and its readiness reads ask the decider",
  "src/gateway/routable-keys-notice.ts": "a notice's wording",
  "src/gateway/store-strip-notice.ts": "an alert's wording: reads the heal's restored-agentUse flag",
  "src/gateway/server-methods/onboard-account-use.ts": "Accounts rows: shows the switches",
  "src/gateway/server-methods/onboard-agent-use.ts": "Accounts rows: shows the agents switch",
  "src/gateway/server-methods/providers-places.ts": "the places RPCs: reads and writes places for the page",
  "src/migrations/2026-11-14-account-places-per-kind.ts": "a past migration",
};

function sourceFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "src", "extensions"], { cwd: RUNTIME, encoding: "utf8" });
  return out
    .split("\n")
    .filter((file) => /\.(ts|mts)$/.test(file) && !/\.test(-helpers)?\.ts$|\.test-helpers\.ts$|\.d\.ts$/.test(file));
}

describe("every reader of an account's place or agent-use switch asks the Use in Arc decider", () => {
  it("names no reader that decides without it", () => {
    const unasked: string[] = [];
    for (const file of sourceFiles()) {
      const text = fs.readFileSync(path.join(RUNTIME, file), "utf8");
      if (!READS_PLACE_OR_AGENT_USE.test(text) || ASKS_THE_DECIDER.test(text) || NOT_A_USE_DECISION[file]) {
        continue;
      }
      unasked.push(file);
    }
    expect(unasked).toEqual([]);
  });

  it("names no file in the list that no longer reads them", () => {
    const stale = Object.keys(NOT_A_USE_DECISION).filter((file) => {
      const full = path.join(RUNTIME, file);
      return !fs.existsSync(full) || !READS_PLACE_OR_AGENT_USE.test(fs.readFileSync(full, "utf8"));
    });
    expect(stale).toEqual([]);
  });

  it("the place-only readers 01 names ask the decider itself", () => {
    for (const file of [
      "src/agents/auth-profiles/routability.ts",
      "src/agents/auth-profiles/order.ts",
      "src/agents/availability/evaluate.ts",
      "src/gateway/harness-pool/pool.ts",
      "src/agents/providers/provider-access.ts",
      "src/agents/routing/chat-row-routability.ts",
    ]) {
      expect(fs.readFileSync(path.join(RUNTIME, file), "utf8"), file).toMatch(/accountUseRefusal\(/);
    }
  });
});
