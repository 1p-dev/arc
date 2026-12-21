import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// An agent turns an account's use switch ON ("Use in Arc", "Unattended work", "Other people's use", "Let my agents use
// it") only with the operator's yes on an approval card (Mai, 7 Dec 2026 04:56): never with its own confirm token. This
// pins the writers' callers, so a new tool, route or extension that writes a switch must be named here, and the two
// agent tools must ask the card before any write that can turn one on.

const RUNTIME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const WRITES_A_SWITCH = /\b(writeAccountUse|setAccountUse|setAccountAgentUse)\b/;

/** Every file that names a switch writer, with who it is and whether it can turn a switch on. */
const WRITERS: Record<string, string> = {
  "src/agents/auth-profiles/account-use.ts": "the writer itself (setAccountUse, writeAccountUse)",
  "src/agents/auth-profiles/agent-use.ts": "the agents switch's writer itself (setAccountAgentUse)",
  "src/agents/auth-profiles/account-use-upgrade.ts":
    "the one-time upgrade at boot, by: upgrade: records the defaults; turns on only Unattended work or Other people's use where the default was off, never Use in Arc or agent use",
  "src/agents/auth-profiles/store-heal.ts":
    "the boot heal of a stripped store with no sidecar, by: upgrade: settles the defaults as the upgrade would; turns on only Unattended work or Other people's use on a non-billing account whose default was off, never Use in Arc or agent use",
  "src/agents/tools/providers-account-use.ts":
    "the agent tool: turning on hands its writer to askOperatorToTurnOn, which calls it only on the card's yes",
  "src/agents/tools/providers-agent-use.ts":
    "the agent tool: turning on hands its writer to askOperatorToTurnOn, which calls it only on the card's yes",
  "src/gateway/method-scopes.ts": "names the operator RPCs' scopes; writes nothing",
  "src/gateway/server-methods/providers-account-use.ts": "the operator's RPC: refuses any caller but the operator",
  "src/gateway/server-methods/providers-agent-use.ts": "the operator's RPC: refuses any caller but the operator",
};

/** A direct write of a switch map, or the key list that reaches one: what the writers above do inside. */
const WRITES_A_MAP =
  /\.(arcUse|agentUse|unattendedUse|othersUse)\s*=(?!=)|\bACCOUNT_USE_STORE_KEY(S|_LIST)\b|\b(arcUse|agentUse|unattendedUse|othersUse)\s*:\s*\{\s*\.\.\.|"(arcUse|agentUse|unattendedUse|othersUse)"/;

/** Every file that writes a switch map directly (or names the key list that does), with why it turns nothing on. */
const MAP_WRITERS: Record<string, string> = {
  "src/canon/account-use.ts": "defines the store keys; writes nothing",
  "src/agents/auth-profiles/account-use.ts": "setAccountUse, the one writer of the three use maps",
  "src/agents/auth-profiles/agent-use.ts": "setAccountAgentUse, the one writer of the agents map",
  "src/agents/auth-profiles/account-use-refusal.ts": "reads the maps to decide; writes nothing",
  "src/agents/auth-profiles/adapter-sync.ts":
    "store plumbing: restores the values it captured before a sync, never new ones",
  "src/agents/auth-profiles/integrity.ts": "store plumbing: prunes removed accounts and empty maps",
  "src/agents/auth-profiles/migrate-virtual-accounts.ts":
    "store plumbing: carries an account's own values to its new id",
  "src/agents/auth-profiles/store-heal.ts":
    "the boot heal: drops upgrade-stamped Unattended work on billing accounts; its writes go through setAccountUse",
  "src/agents/auth-profiles/store-sidecar.ts":
    "store plumbing: names the maps in the store keys and restores entries a legacy rewrite stripped from the sidecar, never new values",
  "src/agents/auth-profiles/store.ts": "store plumbing: load, merge and save carry the maps as they are",
  "src/agents/harnesses/machine-sign-in-account.ts":
    "the machine sign-in writer: a sign-in home's new account starts with the computer's own agents setting as the operator left it, copied once when the account is made, never a new value",
  "src/agents/providers/player-one-trial-move.ts":
    "store plumbing: the trial move renames an account and carries its own values to the new id, never new ones",
};

function sourceFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "src", "extensions"], { cwd: RUNTIME, encoding: "utf8" });
  return out
    .split("\n")
    .filter((file) => /\.(ts|mts)$/.test(file) && !/\.test(-helpers)?\.ts$|\.test-helpers\.ts$|\.d\.ts$/.test(file));
}

function read(file: string): string {
  return fs.readFileSync(path.join(RUNTIME, file), "utf8");
}

/** The body of the first `if (allowed) {` block, by brace count. */
function allowedBlock(text: string): string {
  const start = text.indexOf("if (allowed) {");
  expect(start).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = text.indexOf("{", start); i < text.length; i += 1) {
    if (text[i] === "{") {
      depth += 1;
    }
    if (text[i] === "}") {
      depth -= 1;
    }
    if (depth === 0) {
      return text.slice(start, i + 1);
    }
  }
  throw new Error("unbalanced block");
}

describe("an agent turns a use switch on only through the operator's card", () => {
  it("names every file that writes a switch, with whether it can turn one on", () => {
    const named = sourceFiles().filter((file) => WRITES_A_SWITCH.test(read(file)));
    expect(named.toSorted()).toEqual(Object.keys(WRITERS).toSorted());
  });

  it("names every file that writes a switch map directly, none of them an agent tool or extension", () => {
    const named = sourceFiles().filter((file) => WRITES_A_MAP.test(read(file)));
    expect(named.toSorted()).toEqual(Object.keys(MAP_WRITERS).toSorted());
  });

  it("the operator RPCs refuse any caller but the operator before they write", () => {
    for (const file of [
      "src/gateway/server-methods/providers-account-use.ts",
      "src/gateway/server-methods/providers-agent-use.ts",
    ]) {
      const text = read(file);
      const refuse = text.indexOf("if (!isOperatorCaller(client))");
      const write = text.search(/await (writeAccountUse|setAccountAgentUse)\(/);
      expect({ file, refuse: refuse > -1, before: refuse < write }).toEqual({ file, refuse: true, before: true });
    }
  });

  // T-1207 (turn-on cards don't block): the turn no longer waits on the card. The tool hands its writer to the card
  // helper, by reference, and returns "asked on a card"; the helper calls it only in the branch the operator's yes
  // takes, with the card's `by` and the switch's state as the card showed it (a stale yes writes nothing).
  it("each agent tool, turning on, hands its writer to the card and calls no writer itself", () => {
    for (const file of ["src/agents/tools/providers-account-use.ts", "src/agents/tools/providers-agent-use.ts"]) {
      const text = read(file);
      const block = allowedBlock(text);
      expect({ file, asks: /askOperatorToTurnOn\(/.test(block) }).toEqual({ file, asks: true });
      expect({ file, handsWriter: /\bwrite:\s*deps\.write\b/.test(block) }).toEqual({ file, handsWriter: true });
      // No writer is CALLED while turning on: not deps.write(, not a writer by name.
      expect({ file, calls: /\bwrite\s*\(|\b(writeAccountUse|setAccountAgentUse)\s*\(/.test(block) }).toEqual({
        file,
        calls: false,
      });
      // No agent-held token turns a switch on.
      const selfConfirms = /accountUseOnConfirm|consumeConfirmToken|issueConfirmToken/.test(text);
      expect({ file, selfConfirms }).toEqual({ file, selfConfirms: false });
    }
    // agent_use: its confirm step (turning off) comes only after the turning-on block has returned.
    const agentUse = read("src/agents/tools/providers-agent-use.ts");
    expect(agentUse.indexOf(allowedBlock(agentUse)) + allowedBlock(agentUse).length).toBeLessThan(
      agentUse.indexOf("harnessAgentUseConfirmRefusal({"),
    );
  });

  it("the card calls the writer once, only in the operator's yes branch, with the card's by and the state as asked", () => {
    const card = read("src/agents/tools/account-use-card.ts");
    const calls = [...card.matchAll(/\bwrite\s*\(/g)];
    expect(calls).toHaveLength(1);
    const yes = card.indexOf('if (answer === "yes")');
    expect(yes).toBeGreaterThan(-1);
    // The one call sits inside the yes branch.
    const branch = card.slice(yes, yes + card.slice(yes).indexOf("\n  }\n") + 4);
    expect(branch).toMatch(/\bwrite\s*\(/);
    expect(branch).toMatch(/by:\s*`\$\{[^}]+\}: \$\{APPROVED_ON_CARD\}`/);
    expect(branch).toMatch(/asAsked/);
    // APPROVED_ON_CARD is written nowhere else.
    expect(card.match(/\$\{APPROVED_ON_CARD\}/g)?.length).toBe(1);
  });
});
