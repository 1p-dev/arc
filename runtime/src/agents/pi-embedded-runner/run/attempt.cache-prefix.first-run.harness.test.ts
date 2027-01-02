import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../../test/helpers/bundled-provider-plugins.js";
import { scaleTestTimeout } from "../../../../test/helpers/timeout-scale.js";

vi.mock("../../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin]);

/**
 * First-run setup chat replay through the real embedded runner (`run.ts` ->
 * `attempt.ts`), real prompt builder hook, real shipped skills, and real
 * Anthropic cache-control stream wrapper.
 *
 * Verifies that while `BOOTSTRAP.md` is on disk in `agent:main:aa:onboarding`,
 * saving the agent name (`site_admin` `update_agent`) and the operator's name
 * (`operator_notes` `set_name`) keeps the cached tools, system prompt, and
 * earlier messages byte-identical while delivering the new names on the next
 * turn's append-only tail, and that finishing setup (`ROLE.md` +
 * `onboarding_complete`) rewrites the system prompt once with both back in it.
 */

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "attempt-cache-prefix-first-run-"));
const previousEnv = {
  HOME: process.env.HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  PLAYER_ONE_TEST_HARNESS_PROVIDER: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER,
  PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT,
};
const HARNESS_PORT = 23_100 + (process.pid % 800);
process.env.HOME = tempHome;
process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
delete process.env.PLAYER_ONE_CONFIG_PATH;
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT = String(HARNESS_PORT);
fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });

await import("../../tools/core-tools-install.js");
const { ensureTestHarnessServerStarted, stopTestHarnessServer, testHarnessServerState } =
  await import("../../test-harness/registry.js");
const { runEmbeddedPiAgent } = await import("../run.js");
const { loadConfig } = await import("../../../config/config.js");
const { mutateSessionStoreEntry, resolveStorePath } = await import("../../../config/sessions.js");
const { setSessionsDbPathForTests } = await import("../../../config/sessions/sessions-db.js");
const { getActivePluginRegistry, getActivePluginRegistryKey, setActivePluginRegistry } =
  await import("../../../plugins/runtime.js");
const { upsertAuthProfile } = await import("../../auth-profiles/profiles.js");
const { getDefaultConfig, writePromptConfig } = await import("../../prompt-config/config.js");
const { ensureOrchestrationSkills } = await import("../../skills/sync.js");
const { ensureOperatorCard, readOperatorCardFactsFromStore } =
  await import("../../../flowdown/runtime/operator-card.js");
const { registerOperatorCardFacts, resetOperatorCardFactsForTests } =
  await import("../../../infra/operator-card-facts.js");
const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../../../player-one-db/orchestration-store.js");
const { ONBOARDING_SESSION_KEY } = await import("../../../platform/onboarding-constants.js");
const { WELCOME_TOOLS } = await import("../../../platform/onboarding-welcome-tools.js");

type RunParams = Parameters<typeof runEmbeddedPiAgent>[0];
type PlayerOneConfig = ReturnType<typeof loadConfig>;
type PluginRegistry = NonNullable<ReturnType<typeof getActivePluginRegistry>>;
type AnthropicTool = { name?: string; defer_loading?: boolean };
type AnthropicBody = { model?: string; system?: unknown; tools?: AnthropicTool[]; messages?: unknown[] };

const AGENT_ID = "main";
const PROVIDER = "anthropic";
const MODEL = "claude-sonnet-5-6";
const HARNESS_MODEL = "anthropic-128k-vision";
const CASE_BUDGET_MS = scaleTestTimeout(300_000);

const repoRoot = path.resolve(import.meta.dirname, "../../../../..");
const assetsDir = path.join(repoRoot, "runtime/assets");
const workspaceDir = path.join(process.env.PLAYER_ONE_STATE_DIR, "workspaces", AGENT_ID);
const agentHome = path.join(process.env.PLAYER_ONE_STATE_DIR, "agents", AGENT_ID);
const agentDir = path.join(agentHome, "agent");
const sessionsDir = path.join(agentHome, "sessions");

function rawConfig(relayOrigin: string) {
  return {
    agents: {
      list: [{ id: AGENT_ID, default: true, workspace: workspaceDir }],
      defaults: { workspace: workspaceDir },
    },
    models: { providers: { [PROVIDER]: { baseUrl: relayOrigin, models: [] } } },
    plugins: { enabled: true, allow: ["anthropic"], deny: ["mcp", "ollama", "player-one-models"] },
  };
}

type Relayed = { body: AnthropicBody; status?: number; error?: string };
const relayed: Relayed[] = [];

function startRelay(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let forwarded = raw;
      let record: Relayed | undefined;
      if ((req.url ?? "").startsWith("/v1/messages")) {
        const body = JSON.parse(raw) as AnthropicBody;
        record = { body: JSON.parse(raw) as AnthropicBody };
        relayed.push(record);
        const forwardedTools = (body.tools ?? []).filter((tool) => tool.defer_loading !== true);
        forwarded = JSON.stringify({ ...body, model: HARNESS_MODEL, tools: forwardedTools });
      }
      const upstream = http.request(
        {
          host: "127.0.0.1",
          port: HARNESS_PORT,
          method: req.method,
          path: req.url,
          headers: {
            ...req.headers,
            host: `127.0.0.1:${HARNESS_PORT}`,
            "content-length": Buffer.byteLength(forwarded),
          },
        },
        (answer) => {
          const status = answer.statusCode ?? 502;
          if (record) {
            record.status = status;
          }
          res.writeHead(status, answer.headers);
          if (status < 400) {
            answer.pipe(res);
            return;
          }
          const errorChunks: Buffer[] = [];
          answer.on("data", (chunk: Buffer) => errorChunks.push(chunk));
          answer.on("end", () => {
            const text = Buffer.concat(errorChunks).toString("utf8");
            if (record) {
              record.error = text.slice(0, 300);
            }
            res.end(text);
          });
        },
      );
      upstream.on("error", (error) => {
        if (record) {
          record.error = `relay: ${String(error)}`;
        }
        res.writeHead(502);
        res.end();
      });
      upstream.end(forwarded);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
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

function systemTextOf(body: AnthropicBody | undefined): string {
  const system = body?.system;
  if (typeof system === "string") {
    return system;
  }
  if (!Array.isArray(system)) {
    return "";
  }
  return system
    .map((block) =>
      block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "",
    )
    .join("\n\n");
}

function expectPrefixKept(label: string, previous: AnthropicBody | undefined, next: AnthropicBody | undefined): void {
  expect(previous, `${label}: earlier request missing`).toBeDefined();
  expect(next, `${label}: later request missing`).toBeDefined();
  if (!previous || !next) {
    return;
  }
  expect(bytes(next.tools ?? []), `${label}: tools must stay byte-identical`).toBe(bytes(previous.tools ?? []));
  expect(bytes(next.system), `${label}: system prompt must stay byte-identical`).toBe(bytes(previous.system));
  const earlier = previous.messages ?? [];
  const later = next.messages ?? [];
  expect(later.length, `${label}: later request must append messages`).toBeGreaterThan(earlier.length);
  for (let i = 0; i < earlier.length; i += 1) {
    expect(bytes(later[i]), `${label}: earlier message ${i} must stay byte-identical`).toBe(bytes(earlier[i]));
  }
}

function script(steps: Array<Record<string, unknown>>): void {
  testHarnessServerState()?.setScenario("default", { steps } as never);
}

describe("first-run onboarding chat keeps its cached prompt across naming saves", () => {
  let config: PlayerOneConfig;
  let relay: http.Server | undefined;
  let pluginRegistry: { registry: PluginRegistry; key: string } | undefined;

  beforeAll(async () => {
    setSessionsDbPathForTests(path.join(tempHome, "sessions.db"));
    setOrchestrationDbPathForTests(path.join(tempHome, "orchestration.db"));
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });

    fs.copyFileSync(path.join(repoRoot, "deploy/templates/BOOTSTRAP.md"), path.join(workspaceDir, "BOOTSTRAP.md"));
    fs.copyFileSync(path.join(assetsDir, "workspace-templates/roles/main.md"), path.join(workspaceDir, "ROLE.md"));
    await writePromptConfig(workspaceDir, getDefaultConfig("main"));
    await ensureOrchestrationSkills({ info: () => {}, warn: () => {} }, [assetsDir]);

    ensureOperatorCard();
    registerOperatorCardFacts(readOperatorCardFactsFromStore);

    relay = await startRelay();
    const relayOrigin = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
    fs.writeFileSync(
      path.join(process.env.PLAYER_ONE_STATE_DIR ?? "", "1p.json"),
      JSON.stringify(rawConfig(relayOrigin)),
    );
    await upsertAuthProfile({
      profileId: `${PROVIDER}:harness`,
      agentDir,
      credential: {
        type: "api_key",
        provider: PROVIDER,
        key: "harness-loopback-key", // secret-scan-ok: inert loopback fixture
      },
    });
    config = loadConfig();
    if (!ensureTestHarnessServerStarted()) {
      throw new Error("the test harness provider did not start");
    }
  }, CASE_BUDGET_MS);

  beforeEach(() => {
    if (pluginRegistry && getActivePluginRegistryKey() !== pluginRegistry.key) {
      setActivePluginRegistry(pluginRegistry.registry, pluginRegistry.key);
    }
  });

  afterEach(() => {
    const registry = getActivePluginRegistry();
    const key = getActivePluginRegistryKey();
    if (registry && key) {
      pluginRegistry = { registry, key };
    }
    testHarnessServerState()?.deleteScenario("default");
  });

  afterAll(async () => {
    resetOperatorCardFactsForTests();
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    await new Promise<void>((resolve) => (relay ? relay.close(() => resolve()) : resolve()));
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
    "keeps the system prompt byte-identical after saving names, delivers the new names on the tail, and updates the system prompt once after setup completes",
    async () => {
      const sessionId = "00000000-0000-4000-8000-00000000f001";
      const sessionKey = ONBOARDING_SESSION_KEY;
      const sessionFile = path.join(sessionsDir, "onboarding-first-run.jsonl");
      const storePath = resolveStorePath(config.session?.store, { agentId: AGENT_ID });

      await mutateSessionStoreEntry({
        storePath,
        sessionKey,
        mutate: (existing) => ({
          ...existing,
          sessionId,
          sessionFile,
          updatedAt: Date.now(),
          ownerAuthority: true,
          loadedTools: [...WELCOME_TOOLS],
        }),
      });

      const runTurn = async (runId: string, prompt: string, steps: Array<Record<string, unknown>> = []) => {
        script([...steps, { type: "text", text: `reply:${runId}` }]);
        const before = relayed.length;
        const result = await runEmbeddedPiAgent({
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
          config,
          provider: PROVIDER,
          model: MODEL,
          timeoutMs: scaleTestTimeout(120_000),
          sessionId,
          sessionKey,
          sessionFile,
          runId,
          prompt,
        } as RunParams);
        expect(result.meta.error ?? null, `${runId}: run must finish without error`).toBeNull();
        return relayed.slice(before).map((entry) => entry.body);
      };

      // Turn 1: save agent name and operator name while BOOTSTRAP.md is on disk.
      const turn1Reqs = await runTurn("first-run-names", "Call yourself Nova, and my name is Alex.", [
        {
          type: "tool_call",
          name: "site_admin",
          arguments: {
            action: "update_agent",
            agentId: "main",
            updates: { name: "Nova", "identity.emoji": "✨" },
          },
        },
        {
          type: "tool_call",
          name: "operator_notes",
          arguments: { action: "set_name", name: "Alex" },
        },
      ]);

      // Turn 2: next turn after names are saved; edit ROLE.md and finish onboarding.
      const updatedRole = fs
        .readFileSync(path.join(workspaceDir, "ROLE.md"), "utf8")
        .replace(
          "- **Creature:** _(AI? robot? familiar? ghost in the machine? something weirder?)_\n- **Vibe:** _(how do you come across? sharp? warm? chaotic? calm?)_",
          "- **Creature:** Sharp AI assistant\n- **Vibe:** Direct, calm, practical",
        );
      const turn2Reqs = await runTurn("first-run-setup", "Great, I run a small team and prefer brief replies.", [
        {
          type: "tool_call",
          name: "write",
          arguments: { path: path.join(workspaceDir, "ROLE.md"), content: updatedRole },
        },
        {
          type: "tool_call",
          name: "onboarding_complete",
          arguments: {
            name: "Nova",
            emoji: "✨",
            operator: {
              language: "en",
              notes: "Runs a small team. Prefers brief replies.",
            },
          },
        },
      ]);

      // Turn 3: first turn after setup is saved (BOOTSTRAP.md removed).
      const [turn3Req] = await runTurn("first-run-after-setup", "What should we work on first?");
      // Turn 4: ordinary follow-up after setup.
      const [turn4Req] = await runTurn("first-run-followup", "Let's start there.");

      const turn1First = turn1Reqs[0];
      const turn1Last = turn1Reqs.at(-1);
      const turn2First = turn2Reqs[0];

      // 1. After saving both names, the cached prefix (tools, system, earlier messages) is byte-identical.
      expectPrefixKept("turn 2 after turn 1 name saves", turn1Last, turn2First);
      expect(bytes(turn2First?.system)).toBe(bytes(turn1First?.system));

      // While BOOTSTRAP.md is on disk, name= and ## About the operator stay off the cached system prompt.
      const turn2System = systemTextOf(turn2First);
      expect(turn2System).toContain("## BOOTSTRAP.md");
      expect(turn2System).not.toContain("## About the operator");
      expect(turn2System).not.toContain("## Runtime\nname=");
      expect(turn2System).not.toContain("name=`Ready`");
      expect(turn2System).not.toContain("name=`Nova`");
      expect(turn2System).toContain("## Runtime\nagent=`main` | ws=`");

      // Turn 2's appended tail carries the NEW agent name and the NEW operator name.
      const turn2AddedTail = bytes((turn2First?.messages ?? []).slice((turn1Last?.messages ?? []).length));
      expect(turn2AddedTail).toContain("name=`Nova`");
      expect(turn2AddedTail).toContain("## About the operator");
      expect(turn2AddedTail).toContain("The operator is Alex.");

      // 2. After onboarding_complete removes BOOTSTRAP.md, the system prompt updates once with both back in it.
      const turn3System = systemTextOf(turn3Req);
      expect(bytes(turn3Req?.system)).not.toBe(bytes(turn2First?.system));
      expect(turn3System).not.toContain("## BOOTSTRAP.md");
      expect(turn3System).toContain("## Runtime\nname=`Nova` | agent=`main` |");
      expect(turn3System).toContain("## About the operator");
      expect(turn3System).toContain("The operator is Alex.");
      expect(turn3System).toContain("Runs a small team. Prefers brief replies.");

      // 3. Subsequent ordinary turns keep the post-setup cached prefix byte-identical.
      expectPrefixKept("turn 4 after turn 3 post-setup", turn3Req, turn4Req);
    },
    CASE_BUDGET_MS,
  );
});
