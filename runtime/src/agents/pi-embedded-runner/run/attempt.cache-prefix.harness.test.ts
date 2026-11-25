import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../../../test/helpers/timeout-scale.js";

/**
 * Real turns of one chat, replayed through the embedded runner and the real
 * attempt (`run.ts` -> `attempt.ts`), on the real catalogue row of a Claude
 * model that takes a deferred tool universe, with the Anthropic requests they
 * send read off the wire.
 *
 * Anthropic reads a cached prompt only up to the first byte that differs, so
 * a turn that changes the tools, the system prompt or any earlier message
 * writes the whole of it again. Each turn here takes its history from the
 * transcript the turns before it wrote, as a live chat does, and its request
 * is compared in bytes with the one before: the tools, the system blocks and
 * every message the earlier request carried, with only `cache_control`
 * markers set aside, since the breakpoints move to each request's tail by
 * design.
 *
 * Nothing is mocked. The `anthropic` provider's connection points at the
 * loopback test-harness provider (`models.providers.anthropic.baseUrl`), which
 * answers on `/v1/messages` and records each request as it arrived, so the
 * bytes compared are the ones every stream wrapper, the Anthropic cache
 * wrapper included, has finished with. Nothing reaches Anthropic. The harness
 * adds its own session headers only for its own provider, so these requests
 * carry none: their captures are read from the harness's `all` key, and a
 * scripted reply is posted on its `default` scenario.
 */

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "attempt-cache-prefix-"));
const previousEnv = {
  HOME: process.env.HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  PLAYER_ONE_TEST_HARNESS_PROVIDER: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER,
  PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT,
};
const HARNESS_PORT = 22_000 + (process.pid % 900);
process.env.HOME = tempHome;
process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
delete process.env.PLAYER_ONE_CONFIG_PATH;
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT = String(HARNESS_PORT);
fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });

const { testHarnessOrigin } = await import("../../test-harness/catalog.js");
const { ensureTestHarnessServerStarted, stopTestHarnessServer, testHarnessServerState } =
  await import("../../test-harness/registry.js");
const { runEmbeddedPiAgent } = await import("../run.js");
const { loadConfig } = await import("../../../config/config.js");
const { setSessionsDbPathForTests } = await import("../../../config/sessions/sessions-db.js");
const { upsertAuthProfile } = await import("../../auth-profiles/profiles.js");
const { getDefaultConfig, writePromptConfig } = await import("../../prompt-config/config.js");
const { LEAN_TOOL_KERNEL } = await import("../../tools/policy/lean-tool-kernel.js");

const AGENT_ID = "dev";
const PROVIDER = "anthropic";
const MODEL = "claude-sonnet-5-5";
const workspaceDir = path.join(tempHome, "workspace");
const agentHome = path.join(process.env.PLAYER_ONE_STATE_DIR, "agents", AGENT_ID);
const agentDir = path.join(agentHome, "agent");
const sessionsDir = path.join(agentHome, "sessions");
const CASE_BUDGET_MS = scaleTestTimeout(300_000);
const rawConfig = {
  agents: { list: [{ id: AGENT_ID }], defaults: { workspace: workspaceDir } },
  models: { providers: { [PROVIDER]: { baseUrl: testHarnessOrigin(HARNESS_PORT), models: [] } } },
};

type AnthropicBody = { model?: string; system?: unknown; tools?: unknown[]; messages?: unknown[] };

/** Every request the harness has received, oldest first. */
function allBodies(): AnthropicBody[] {
  return (testHarnessServerState()?.getCaptures("all") ?? [])
    .filter((capture) => capture.protocol === "anthropic-messages")
    .map((capture) => capture.body as AnthropicBody);
}

function withoutCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(withoutCacheControl);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => key !== "cache_control")
        .map(([key, entry]) => [key, withoutCacheControl(entry)]),
    );
  }
  return value;
}

const bytes = (value: unknown) => JSON.stringify(withoutCacheControl(value));

/**
 * The cached prefix `next` must repeat from `previous`, in bytes: its tools,
 * its system blocks and every message `previous` carried, one string each so
 * a failure names the message that moved.
 */
function expectPrefixKept(previous: AnthropicBody, next: AnthropicBody): void {
  const earlier = previous.messages ?? [];
  expect(earlier.length).toBeGreaterThan(0);
  expect((next.messages ?? []).length).toBeGreaterThan(earlier.length);
  expect(bytes(next.tools)).toBe(bytes(previous.tools));
  expect(bytes(next.system)).toBe(bytes(previous.system));
  expect((next.messages ?? []).slice(0, earlier.length).map(bytes)).toEqual(earlier.map(bytes));
}

describe("a chat's turns through the real attempt keep the Anthropic cached prefix", () => {
  const sessionId = "00000000-0000-4000-8000-00000000c001";
  const sessionKey = `agent:${AGENT_ID}:aa:cache-prefix`;
  const chatTurn = () =>
    ({
      agentId: AGENT_ID,
      trigger: "user",
      messageChannel: "webchat",
      origin: { provider: "webchat" },
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      attended: true,
      inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
      workspaceDir,
      agentDir,
      config: loadConfig(),
      provider: PROVIDER,
      model: MODEL,
      sessionId,
      sessionKey,
      sessionFile: path.join(sessionsDir, "cache-prefix.jsonl"),
      timeoutMs: scaleTestTimeout(120_000),
    }) as const;

  /** Runs one turn and returns the requests it sent. */
  async function turn(runId: string, extra: Partial<Parameters<typeof runEmbeddedPiAgent>[0]>) {
    const before = allBodies().length;
    const result = await runEmbeddedPiAgent({ ...chatTurn(), runId, prompt: "", ...extra });
    expect(result.meta.error ?? null).toBeNull();
    const sent = allBodies().slice(before);
    expect(sent.length).toBeGreaterThan(0);
    return sent;
  }

  beforeAll(async () => {
    setSessionsDbPathForTests(path.join(tempHome, "sessions.db"));
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(process.env.PLAYER_ONE_STATE_DIR ?? "", "1p.json"), JSON.stringify(rawConfig));
    const workerConfig = getDefaultConfig("worker");
    await writePromptConfig(workspaceDir, {
      ...workerConfig,
      tools: { hinted: [], ...workerConfig.tools, forceLoaded: [...LEAN_TOOL_KERNEL, "read", "exec"] },
    });
    await upsertAuthProfile({
      profileId: `${PROVIDER}:harness`,
      agentDir,
      credential: {
        type: "api_key",
        provider: PROVIDER,
        key: "harness-loopback-key", // secret-scan-ok: inert loopback fixture
      },
    });
    if (!ensureTestHarnessServerStarted()) {
      throw new Error("the test harness provider did not start");
    }
  }, CASE_BUDGET_MS);

  afterAll(async () => {
    await stopTestHarnessServer();
    setSessionsDbPathForTests(null);
    fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }, CASE_BUDGET_MS);

  it(
    "an ordinary turn repeats the previous turn's request in bytes",
    async () => {
      const [first] = await turn("cache-prefix-turn-1", { prompt: "first question" });
      const [second] = await turn("cache-prefix-turn-2", { prompt: "second question" });

      // The request is the real catalogue row's, on the Anthropic wire, with a
      // tool array and a system prompt worth comparing.
      expect(first?.model).toBe(MODEL);
      expect((first?.tools ?? []).length).toBeGreaterThan(0);
      expect(bytes(first?.system).length).toBeGreaterThan(1_000);
      expectPrefixKept(first!, second!);
    },
    CASE_BUDGET_MS,
  );
});
