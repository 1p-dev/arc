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

const BUILDS_AN_ORDER = /\b(resolveAuthProfileOrder(ForUse)?|partitionRoutableProfiles)\s*\(/;

/** Paths that choose an account for a model call: every one of them partitions, so the decider answers it. */
const CHOOSES: Record<string, string> = {
  "src/agents/auth-profiles/order.ts": "resolveAuthProfileOrderForUse: partitions whenever routableFor is given",
  "src/agents/auth-profiles/select.ts": "the run's account pick (rotation): routableFor chat",
  "src/agents/auth-profiles/session-override.ts": "a session's override and its auto account: routableFor chat",
  "src/agents/auth-profiles/place-session-account.ts": "a new session's account: routableFor chat",
  "src/agents/auth-profiles/place-moving-session.ts": "the move off an account at its limit: routableFor chat",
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
  "src/auto-reply/reply/model-selection.ts": "a session's account for a picked model: routableFor chat",
  "src/commands/agent.ts": "the agent command's account for a model: routableFor chat",
  "src/gateway/harness-pool/seed.ts": "a harness pool's first accounts: routableFor chat",
  "src/gateway/harness-pool/standing.ts": "a harness pool's standing: routableFor chat (listed pools name theirs)",
  "src/gateway/protocol-proxy-account-walk.ts": "the endpoint's account walk for harness requests: routableFor chat",
  "src/agents/auth-profiles/routability.ts": "partitionRoutableProfiles itself, the decider's one caller",
};

/** Paths that build an order without choosing an account for a model call, with what they do instead. */
const READS_ONLY: Record<string, string> = {
  "src/agents/model-auth-label.ts": "the label of the account a session shows; sends nothing",
  "src/agents/providers/discovery-cache.ts": "reads a provider's model list with a key; no model call",
  "src/agents/session-model-authority.ts": "whether a provider is connected at all; sends nothing",
  "src/auto-reply/reply/directive-handling.auth.ts": "the /model status lines; sends nothing",
  "src/commands/auth-choice.apply.api-key-providers.ts": "setup: orders a just-added key; sends nothing",
  "src/commands/models/list.probe.ts": "the operator's own models probe from the CLI, account by account",
  "src/commands/onboard-non-interactive/api-keys.ts": "onboarding: finds a stored key; sends nothing",
  "src/infra/provider-usage.auth.ts": "usage reads, which skip accounts off in Arc by their own check",
  "src/vault/migration/auth-profiles.ts": "the Vault migration of stored credentials; sends nothing",
  "src/vault/migration/provider-credentials.ts": "the Vault migration of provider credentials; sends nothing",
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

  it("every path that chooses an account partitions, so the decider answers it", () => {
    for (const file of Object.keys(CHOOSES)) {
      const text = read(file);
      expect(/routableFor|partitionRoutableProfiles\(/.test(text), file).toBe(true);
    }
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
