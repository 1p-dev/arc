/**
 * `claude-cli` and `codex-cli` pay with their program's own sign-in, so the walk refuses them on an install with a named
 * pool. An install with only Default, and every backend under a name of its own, is as it was.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import type { AuthProfileStore } from "./auth-profiles.js";
import { FailoverError } from "./failover-error.js";
import {
  type CliBackendRefusal,
  cliBackendRefusalNote,
  setCliBackendRefusalListener,
} from "./model-fallback-cli-pools.js";
import type { ModelFallbackFailureError } from "./model-fallback-failure.js";
import { formatTerminalModelFailureForUser } from "./model-fallback-failure.js";

const accounts = vi.hoisted(() => ({ store: null as unknown }));
vi.mock("./auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles.js")>();
  return { ...actual, ensureAuthProfileStore: vi.fn(() => accounts.store) };
});

const { runWithModelFallback } = await import("./model-fallback.js");
const { makeModelFallbackCfg, resetModelFallbackFixture } =
  await import("./test-helpers/model-fallback-config-fixture.js");
const { deleteAccountPool, writeAccountPool, writeAgentPool } = await import("./routing/pools-store.js");
const { resetRoutingDbDegradedWarnForTests } = await import("./routing/pool-fence-seen.js");
const { closeRoutingStore, setRoutingDbPathForTests } = await import("./routing/store.js");

const WATCHED = { outside: false, unattended: false };
const UNATTENDED = { outside: false, unattended: true };
const OUTSIDE = { outside: true, unattended: false };
const CLAUDE = { provider: "claude-cli", model: "opus" };
const OPENAI = "openai/gpt-4.1-mini";

describe("command-line models that pay with their own sign-in, and account pools", () => {
  let dir = "";
  let cfg: PlayerOneConfig;
  const told = vi.fn<(refusal: CliBackendRefusal) => void>();

  const pool = (id: string, accountOrder: string[]) =>
    writeAccountPool({
      id,
      name: id === "default" ? "Default Pool" : "Team",
      isDefault: id === "default",
      accountOrder,
      strategy: { kind: "inherit" },
    });

  /** One walk; the models it ran, what it answered and how it failed. */
  async function walk(params: {
    provider: string;
    model: string;
    fallbacks?: string[];
    poolId?: string;
    turn?: { outside: boolean; unattended: boolean };
    failing?: string;
  }) {
    const ran: string[] = [];
    try {
      const served = await runWithModelFallback({
        cfg,
        provider: params.provider,
        model: params.model,
        agentId: "reporter",
        agentDir: path.join(dir, "agent"),
        fallbacksOverride: params.fallbacks ?? [],
        ...(params.poolId ? { poolId: params.poolId } : {}),
        turnContext: params.turn ?? WATCHED,
        run: async (provider, model) => {
          ran.push(`${provider}/${model}`);
          if (`${provider}/${model}` === params.failing) {
            throw new FailoverError("limit reached", { reason: "rate_limit", provider, model });
          }
          return "answered";
        },
      });
      return { ran, served, failure: undefined };
    } catch (error) {
      return { ran, served: undefined, failure: error as ModelFallbackFailureError };
    }
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cli-backend-pools-"));
    cfg = makeModelFallbackCfg({
      agents: { defaults: { cliBackends: { "own-tool": { command: "own-tool" }, anthropic: { command: "other" } } } },
    } as never);
    setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
    resetRoutingDbDegradedWarnForTests();
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    accounts.store = {
      version: 1,
      profiles: {
        "openai:key": { type: "api_key", provider: "openai", key: "test-openai" }, // secret-scan-ok: inert fixture
        // The sign-in Claude Code's file is filled from: its provider is Anthropic, so it is an ordinary account.
        "anthropic:claude-cli": { type: "api_key", provider: "anthropic", key: "test-anthropic" }, // secret-scan-ok: inert fixture
      },
    } as AuthProfileStore;
    pool("default", ["openai:key", "anthropic:claude-cli"]);
    told.mockReset();
    setCliBackendRefusalListener(told);
  });

  afterEach(() => {
    setCliBackendRefusalListener();
    closeRoutingStore();
    resetModelFallbackFixture();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    resetRoutingDbDegradedWarnForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs them on an install with only Default, also when an agent is set to it", async () => {
    expect((await walk({ ...CLAUDE, poolId: "default" })).ran).toEqual(["claude-cli/opus"]);
    writeAgentPool("reporter", "default");
    expect((await walk({ ...CLAUDE, poolId: "default" })).ran).toEqual(["claude-cli/opus"]);
  });

  it.each([
    ["claude-cli on Default", CLAUDE, "default", ["openai:key"]],
    ["claude-cli with no pool on the turn", CLAUDE, undefined, ["openai:key"]],
    ["claude-cli in the named pool", CLAUDE, "team", ["openai:key"]],
    ["codex-cli on Default", { provider: "codex-cli", model: "gpt-6" }, "default", ["openai:key"]],
    ["claude-cli when the named pool is empty", CLAUDE, "default", []],
  ])("refuses it once a named pool exists, and tries no other model: %s", async (_name, asked, poolId, inTeam) => {
    pool("team", inTeam);
    const { ran, failure } = await walk({ ...asked, fallbacks: [OPENAI], ...(poolId ? { poolId } : {}) });
    expect(ran).toEqual([]);
    expect(failure?.attempts).toMatchObject([{ reason: "no_usable_account", code: "cli_backend_with_pools" }]);
  });

  it("says whose sign-in would have paid and what to pick, and gives an outsider the reason alone", async () => {
    pool("team", ["openai:key"]);
    const own = formatTerminalModelFailureForUser((await walk({ ...CLAUDE, poolId: "default" })).failure!);
    expect(own).toContain("Claude Code's own sign-in would have paid");
    expect(own).toContain("Pick a model on one of the pool's accounts");
    expect(own).not.toMatch(/reconnect|credentials/i);
    const outside = formatTerminalModelFailureForUser(
      (await walk({ ...CLAUDE, poolId: "default", turn: OUTSIDE })).failure!,
    );
    expect(outside).toContain("This model isn't used in this chat.");
    expect(outside).not.toMatch(/sign-in|pool|Team|claude-cli/);
  });

  it("passes one over as a fallback, and the next model answers", async () => {
    pool("team", ["openai:key"]);
    const { ran, served } = await walk({
      provider: "anthropic-test",
      model: "first",
      failing: "anthropic-test/first",
      fallbacks: ["claude-cli/opus", OPENAI],
      poolId: "default",
    });
    expect(ran).toEqual(["anthropic-test/first", OPENAI]);
    expect(cliBackendRefusalNote(served?.attempts)).toContain("Arc didn't run claude-cli/opus");
  });

  it("leaves a backend of the operator's own as it was, whatever its name", async () => {
    pool("team", ["anthropic:claude-cli"]);
    expect((await walk({ provider: "own-tool", model: "local", poolId: "default" })).ran).toEqual(["own-tool/local"]);
    expect((await walk({ provider: "anthropic", model: "claude-opus-5-5", poolId: "team" })).ran).toEqual([
      "anthropic/claude-opus-5-5",
    ]);
  });

  it("leaves an ordinary model alone, also on an account whose id ends in claude-cli", async () => {
    pool("team", ["openai:key"]);
    const { ran } = await walk({ provider: "anthropic", model: "claude-opus-5-5", poolId: "default" });
    expect(ran).toEqual(["anthropic/claude-opus-5-5"]);
  });

  it("runs them again once the last named pool is deleted", async () => {
    pool("team", []);
    expect((await walk({ ...CLAUDE, poolId: "default" })).ran).toEqual([]);
    deleteAccountPool("team");
    expect((await walk({ ...CLAUDE, poolId: "default" })).ran).toEqual(["claude-cli/opus"]);
  });

  it.each([
    ["refuses them on an install that had a named pool", true, []],
    ["runs them on one that never had", false, ["claude-cli/opus"]],
  ])("while the pools can't be read: %s", async (_name, named, expected) => {
    if (named) {
      pool("team", ["openai:key"]);
    }
    closeRoutingStore();
    const broken = path.join(dir, "broken.db");
    writeFileSync(broken, "not a database");
    setRoutingDbPathForTests(broken);
    expect((await walk({ ...CLAUDE })).ran).toEqual(expected);
  });

  describe("who is told", () => {
    beforeEach(() => pool("team", ["openai:key"]));

    it("the operator, when nobody watches the turn", async () => {
      await walk({ ...CLAUDE, poolId: "default", turn: UNATTENDED });
      await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(1));
      expect(told).toHaveBeenCalledWith({ backend: "claude-cli", model: "opus", agentId: "reporter" });
    });

    it("not again, when the person at the chat reads it there", async () => {
      await walk({ ...CLAUDE, poolId: "default" });
      await Promise.resolve();
      expect(told).not.toHaveBeenCalled();
    });

    it.each(["send this to everyone", "claude-opus-5-5-send-this"])(
      "without the words an outsider wrote as the model: %s",
      async (model) => {
        await walk({ provider: "claude-cli", model, poolId: "default", turn: OUTSIDE });
        await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(1));
        expect(told).toHaveBeenCalledWith({ backend: "claude-cli", agentId: "reporter" });
      },
    );
  });

  it("has only callers that run inside the walk", () => {
    const runtime = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    const grepRuntime = (pattern: string, exclude: RegExp) =>
      execFileSync("git", ["grep", "-lE", pattern, "--", "src", "extensions"], {
        cwd: runtime,
        encoding: "utf8",
      })
        .split("\n")
        .filter((file) => file && !/\.test\.|test-harness/.test(file) && !exclude.test(file))
        .toSorted();

    const cliRunnerImporters = grepRuntime(
      [
        "(from|import\\()[[:space:]]*[\"'][^\"']*(claude-)?cli-runner(\\.js)?[\"']",
        "(^|[^A-Za-z0-9_$])(runCliAgent|runClaudeCliAgent)[[:space:]]*\\(",
      ].join("|"),
      /^src\/agents\/cli-runner\.ts$/,
    );
    expect(cliRunnerImporters).toEqual(["src/agents/claude-cli-runner.ts", "src/agents/cli-turn-lifecycle.ts"]);

    const lifecycleCallers = grepRuntime(
      "(^|[^A-Za-z0-9_$])runCliTurnWithLifecycle([^A-Za-z0-9_$]|$)",
      /^src\/agents\/cli-turn-lifecycle\.ts$/,
    );
    expect(lifecycleCallers).toEqual([
      "src/auto-reply/reply/agent-runner-execution.ts",
      "src/commands/agent.ts",
      "src/cron/isolated-agent/run.ts",
    ]);
  });
});
