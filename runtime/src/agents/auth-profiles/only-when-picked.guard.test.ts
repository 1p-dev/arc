import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// "Only when you pick it" is never a fallback (Frank, 7 Dec 2026 12:55, T-1207). The one decider,
// `onlyWhenPickedRefusal`, sits in `partitionRoutableProfiles`, the one place a kept-out account is let into an order.
// This pins every file that builds a provider's account order or partitions one: a path that chooses an account for a
// model call must partition (pass `routableFor`, or call `partitionRoutableProfiles`) so the decider answers it; a path
// that only reads, lists, labels or sets up must say so here. A new caller turns this red until it is named.

const RUNTIME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const BUILDS_AN_ORDER =
  /\b(resolveAuthProfileOrder(ForUse)?|resolveUsableAuthProfileOrder|partitionRoutableProfiles|selectAuthProfile)\s*\(/;
const CALL =
  /\b(resolveAuthProfileOrder(?:ForUse)?|resolveUsableAuthProfileOrder|partitionRoutableProfiles|selectAuthProfile)\s*\(/g;

/** Paths that choose an account for a model call: every one of them partitions, so the decider answers it. */
const CHOOSES: Record<string, string> = {
  "src/agents/auth-profiles/order.ts": "resolveAuthProfileOrderForUse: partitions whenever routableFor is given",
  "src/agents/auth-profiles/select.ts": "the run's account pick (rotation): routableFor chat",
  "src/agents/auth-profiles/session-override.ts": "a session's override and its auto account: routableFor chat",
  "src/agents/auth-profiles/place-session-account.ts": "a new session's account: routableFor chat",
  "src/agents/auth-profiles/place-moving-session.ts": "the move off an account at its limit: routableFor chat",
  "src/agents/auth-profiles/return-to-plan.ts": "the plan account a chat goes back to: routableFor chat",
  "src/agents/auth-profiles/operator-router-pick.ts":
    "the accounts of a router model the operator picked, for a compaction: routableFor chat",
  "src/agents/auth-profiles/drop-agent-named-account.ts":
    "whether another account can take the place of one a move to the default brought: routableFor chat, automatic use",
  "src/agents/auth-profiles/picked-account-hold.ts":
    "whether another account may answer for a picked one that can't be used: routableFor chat",
  "src/agents/auth-profiles/another-account.ts":
    "whether a start may go ahead on another account than the named one at its limit: routableFor chat",
  "src/agents/btw.ts": "a side question's account while the chat's own rests: routableFor chat",
  "src/agents/claude-cli-provision.ts": "a CLI harness's sign-in: partitionRoutableProfiles with only sign-ins",
  "src/agents/compaction-account.ts": "compaction's account: routableFor chat",
  "src/agents/model-auth.ts":
    "the key hand-out (side calls, the run's key-only path): routableFor, refuses before a key",
  "src/agents/model-fallback.ts":
    "the fallback walk, chat pins and agent defaults: routableFor chat, skips the candidate",
  "src/agents/pi-auth-credentials.ts":
    "pi's per-provider credential (compaction's fallback key): partitionRoutableProfiles",
  "src/agents/pi-embedded-runner/run.ts":
    "the run's account candidates (cron, btw, scheduled payloads): routableFor chat",
  "src/agents/auth-profiles/leave-out-unserving-pick.ts":
    "whether a side question may use the chat's picked account for its model: routableFor chat",
  "src/auto-reply/reply/model-selection.ts": "a session's account for a picked model: routableFor chat",
  "src/commands/agent.ts": "the agent command's account for a model: routableFor chat",
  "src/gateway/harness-pool/picked-account.ts":
    "the accounts that may stand in for a harness chat's picked one: routableFor chat, automatic use only",
  "src/gateway/harness-pool/pool.ts": "the accounts a pool-bound API key is served by: routableFor chat",
  "src/gateway/harness-pool/seed.ts": "a harness pool's first accounts: routableFor chat",
  "src/gateway/harness-pool/standing.ts": "a harness pool's standing: routableFor chat (listed pools name theirs)",
  "src/gateway/protocol-proxy-account-walk.ts": "the endpoint's account walk for harness requests: routableFor chat",
  "src/gateway/server-methods/models.ts":
    "models.list and models.get servedBy: asks the #1049 order and partition which account answers a chat model (routableFor chat)",
  "src/agents/auth-profiles/routability.ts": "partitionRoutableProfiles itself, the decider's one caller",
  "src/agents/auth-profile-rotation.ts": "the run's rotation to the next account: routableFor chat",
  "src/agents/providers/provider-access.ts":
    "the side-call seam (web search, image and media tools, embeddings, speech): asks onlyWhenPickedRefusal itself before it lifts a kept-out account",
};

/**
 * Calls in a choosing file that pass neither `routableFor` nor `listed`, by file, with why each is still answered by
 * the decider. A new kind-less call in a choosing file turns the count red until it is named here.
 */
const KINDLESS_CALLS: Record<string, { count: number; why: string }> = {
  "src/agents/auth-profiles/order.ts": {
    count: 2,
    why:
      "resolveAuthProfileOrder hands its params on to ...ForUse. resolveUsableAuthProfileOrder takes no kind: " +
      "its callers are catalogue and discovery reads (READS_ONLY), and a caller that chooses an account for a model " +
      "call must use resolveAuthProfileOrder with routableFor",
  },
  "src/agents/claude-cli-provision.ts": { count: 1, why: "the sign-ins' order, then partitionRoutableProfiles" },
  "src/agents/pi-auth-credentials.ts": { count: 1, why: "the provider's order, then partitionRoutableProfiles" },
  "src/agents/model-auth.ts": {
    count: 1,
    why: "hasAvailableAuthForProvider: whether any key resolves at all; hands no key to a call",
  },
  "src/gateway/harness-pool/standing.ts": {
    count: 1,
    why: "a pool the operator listed: its accounts are named one by one, each its own pick, the same as model@profile",
  },
  "src/agents/providers/provider-access.ts": {
    count: 3,
    why:
      "accountFromStore's selector: its kind is judged by keptOutOfKind and onlyWhenPickedRefusal beside it. " +
      "refusalForPool's two orders (the turn's pool, then the provider's own accounts as `listed`) choose no account: " +
      "they only ask whether each is empty, to name not-in-pool, and the selector after them judges the kind. " +
      "Partitioning them by kind would turn an only-when-picked or kept-out refusal into not-in-pool " +
      "(provider-access.pool.test.ts pins it)",
  },
};

/** Paths that build an order without choosing an account for a model call, with what they do instead. */
const READS_ONLY: Record<string, string> = {
  "extensions/cloudflare-ai-gateway/index.ts": "the catalogue's first usable key; no model call",
  "extensions/github-copilot/index.ts": "the catalogue's host from the first usable account; no model call",
  "src/agents/model-auth-label.ts": "the label of the account a session shows; sends nothing",
  "src/agents/models-config.providers.ts": "catalogue and discovery first-key shortcuts; no model call",
  "src/agents/provider-off.ts":
    "whether every account a call could use is behind a router that is off; picks none and sends nothing",
  "src/agents/providers/discovery-cache.ts": "reads a provider's model list with a key; no model call",
  "src/agents/providers/model-declined-by-accounts.ts":
    "whether the accounts the walk would use decline a model; picks none and sends nothing",
  "src/agents/session-model-authority.ts": "whether a provider is connected at all; sends nothing",
  "src/gateway/default-model-move.ts":
    "the accounts a chat may use by itself, to tell whether one offers the newer model: routableFor chat; sends nothing",
  "src/auto-reply/reply/directive-handling.auth.ts": "the /model status lines; sends nothing",
  "src/commands/auth-choice.apply.api-key-providers.ts": "setup: orders a just-added key; sends nothing",
  "src/commands/models/list.probe.ts": "the operator's own models probe from the CLI, account by account",
  "src/commands/onboard-non-interactive/api-keys.ts": "onboarding: finds a stored key; sends nothing",
  "src/infra/provider-usage.auth.ts": "usage reads, which skip accounts off in Arc by their own check",
  "src/sessions/model-pool-refusal.ts":
    "whether the pool leaves a picked model any account, before the pick is written; picks none and sends nothing",
  "src/vault/migration/auth-profiles.ts": "the Vault migration of stored credentials; sends nothing",
  "src/vault/migration/provider-credentials.ts": "the Vault migration of provider credentials; sends nothing",
  "src/voice/phone-line-pool.ts":
    "whether a phone line's pool has an account for the call's model, to say why a reply failed; sends nothing",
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

describe("only when you pick it is never a fallback: every account order asks the one decider", () => {
  it("names every file that builds or partitions an account order", () => {
    const named = sourceFiles().filter((file) => BUILDS_AN_ORDER.test(read(file)));
    expect(named.toSorted()).toEqual([...Object.keys(CHOOSES), ...Object.keys(READS_ONLY)].toSorted());
  });

  // The literal `routableFor` only: a call that names `listed` alone on one branch has no kind there (review, M3/MB/MC).
  it("every call in a path that chooses an account names its kind, or is named here with why", () => {
    const kindless: Record<string, number> = {};
    for (const file of Object.keys(CHOOSES)) {
      const text = read(file);
      for (const match of text.matchAll(CALL)) {
        const start = match.index ?? 0;
        if (/function\s*$/.test(text.slice(Math.max(0, start - 30), start))) {
          continue;
        }
        // The call's own argument list, by paren count.
        let depth = 1;
        let end = start + match[0].length;
        while (depth > 0 && end < text.length) {
          depth += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0;
          end += 1;
        }
        const args = text.slice(start + match[0].length, end);
        if (match[1] !== "partitionRoutableProfiles" && !/routableFor/.test(args)) {
          kindless[file] = (kindless[file] ?? 0) + 1;
        }
      }
    }
    expect(kindless).toEqual(
      Object.fromEntries(Object.entries(KINDLESS_CALLS).map(([file, { count }]) => [file, count])),
    );
  });

  it("the side-call seam asks the decider before it lifts a kept-out account", () => {
    const text = read("src/agents/providers/provider-access.ts");
    const asks = text.indexOf("onlyWhenPickedRefusal({");
    expect(asks).toBeGreaterThan(-1);
    expect(
      text.indexOf("// Chosen on purpose: an account kept out of the kind serves it when no other can."),
    ).toBeGreaterThan(asks);
  });

  it("the partition asks the decider before it hands a kept-out account to anyone", () => {
    const text = read("src/agents/auth-profiles/routability.ts");
    const start = text.indexOf("export function partitionRoutableProfiles(");
    const end = text.indexOf("\n}\n", start);
    const body = text.slice(start, end);
    const asks = body.indexOf("onlyWhenPickedRefusal(");
    expect(asks).toBeGreaterThan(-1);
    // Both returns that can carry a kept-out account come after the decider: the allowed-model free accounts and the
    // whole order of a model picked on purpose.
    expect(body.indexOf("const free = order.filter")).toBeGreaterThan(asks);
    expect(body.lastIndexOf("return { routable: [...order], keptOut: [] };")).toBeGreaterThan(asks);
  });

  it("the walk and the key hand-out refuse with the decider's answer before any key", () => {
    const walk = read("src/agents/model-fallback.ts");
    expect(walk).toMatch(/profileIds\.length === 0 && onlyWhenPicked\)/);
    const auth = read("src/agents/model-auth.ts");
    const refuse = auth.indexOf("if (onlyWhenPicked) {");
    expect(refuse).toBeGreaterThan(-1);
    // The refusal comes before the order is walked for a key.
    expect(auth.indexOf("resolveApiKeyForProfile({", refuse)).toBeGreaterThan(refuse);
  });
});
