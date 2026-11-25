import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../../../test/helpers/timeout-scale.js";

/**
 * Real turns of a chat, replayed through the embedded runner and the real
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
 * scripted reply is posted on its `default` scenario. The core tools are
 * installed as the gateway installs them, so the request carries the agent's
 * real kernel and deferred universe.
 *
 * Time: the process's first turn loads the provider plugins (most of a minute
 * on a light runner; dev-skills/testing-isolation, "The process's first agent
 * turn"). Every turn after it is quick provided it sees the SAME config object,
 * because the plugin hook cache is keyed by the config's identity: the file
 * loads the config once. The global setup's plugin registry swap after each
 * case is undone before the next (`beforeEach`), as the gateway e2e tests do.
 * Each turn's time is printed at the end.
 *
 * The red proofs, run by hand on a runner from `runtime/` (each must turn its
 * case red, then `git checkout -- src` puts the tree back):
 *
 *  (a) The old skip of the image prune for a system-entry turn, back in the
 *      attempt itself: case "a system-entry turn" fails, its request sending
 *      the answered image raw where the ordinary turn sent the marker.
 *
 *        sed -i 's/const didPruneImages = pruneHistoryImagesForTurn(/const didPruneImages = params.resumeFailedTurn || params.inputSystemEntry ? false : pruneHistoryImagesForTurn(/' \
 *          src/agents/pi-embedded-runner/run/attempt.ts
 *
 *  (b) The live attach from before 572869a75e, which re-announced a tool the
 *      model already sees: case "a repeat tools_load" fails, the held tool
 *      moving from the immediate tools to the deferred block.
 *
 *        git show 572869a75e^:runtime/src/agents/pi-embedded-runner/live-tool-attach.ts \
 *          > src/agents/pi-embedded-runner/live-tool-attach.ts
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

await import("../../tools/core-tools-install.js");
const { testHarnessOrigin } = await import("../../test-harness/catalog.js");
const { ensureTestHarnessServerStarted, stopTestHarnessServer, testHarnessServerState } =
  await import("../../test-harness/registry.js");
const { runEmbeddedPiAgent } = await import("../run.js");
const { PRUNED_HISTORY_IMAGE_MARKER } = await import("./history-image-prune.js");
const { loadConfig } = await import("../../../config/config.js");
const { mutateSessionStoreEntry, resolveStorePath } = await import("../../../config/sessions.js");
const { setSessionsDbPathForTests } = await import("../../../config/sessions/sessions-db.js");
const { getActivePluginRegistry, getActivePluginRegistryKey, setActivePluginRegistry } =
  await import("../../../plugins/runtime.js");
const { clearLargeUploads, maybeRecordUpload } = await import("../../../workspaces/large-upload-tracker.js");
const { upsertAuthProfile } = await import("../../auth-profiles/profiles.js");
const { getDefaultConfig, writePromptConfig } = await import("../../prompt-config/config.js");
const { LEAN_TOOL_KERNEL } = await import("../../tools/policy/lean-tool-kernel.js");

type RunParams = Parameters<typeof runEmbeddedPiAgent>[0];
type PlayerOneConfig = ReturnType<typeof loadConfig>;
type PluginRegistry = NonNullable<ReturnType<typeof getActivePluginRegistry>>;
type AnthropicTool = { name?: string; defer_loading?: boolean };
type AnthropicBody = { model?: string; system?: unknown; tools?: AnthropicTool[]; messages?: unknown[] };

const AGENT_ID = "dev";
const PROVIDER = "anthropic";
const MODEL = "claude-sonnet-5-5";
/** A core tool in the agent's deferred universe, outside its kernel. */
const HELD_TOOL = "todo";
const workspaceDir = path.join(tempHome, "workspace");
const agentHome = path.join(process.env.PLAYER_ONE_STATE_DIR, "agents", AGENT_ID);
const agentDir = path.join(agentHome, "agent");
const sessionsDir = path.join(agentHome, "sessions");
const CASE_BUDGET_MS = scaleTestTimeout(300_000);
const rawConfig = {
  agents: { list: [{ id: AGENT_ID }], defaults: { workspace: workspaceDir } },
  models: { providers: { [PROVIDER]: { baseUrl: testHarnessOrigin(HARNESS_PORT), models: [] } } },
};
/** A 1x1 PNG. */
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** Every Anthropic request the harness has received, oldest first. */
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

// --- Shapes: what a failure prints. Counts, roles, block types and tool names, never content. ---

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** A content array's block types, one level into a tool result: `text,image,tool_result>text`. */
function blockKinds(content: unknown): string {
  if (typeof content === "string") {
    return "str";
  }
  if (!Array.isArray(content)) {
    return "-";
  }
  return content
    .map((block) => {
      const record = asRecord(block);
      const type = typeof record?.type === "string" ? record.type : "?";
      const nested = record && Array.isArray(record.content) ? `>${blockKinds(record.content)}` : "";
      return `${type}${nested}`;
    })
    .join(",");
}

function messageShape(message: unknown): string {
  const record = asRecord(message);
  const role = typeof record?.role === "string" ? record.role : "?";
  return `${role}(${blockKinds(record?.content)})`;
}

function imageCount(body: AnthropicBody | undefined): number {
  return (JSON.stringify(body?.messages ?? []).match(/"type":"image"/gu) ?? []).length;
}

function requestShape(body: AnthropicBody | undefined): string {
  if (!body) {
    return "none";
  }
  const messages = body.messages ?? [];
  const text = JSON.stringify(messages);
  const tools = (body.tools ?? []).map((entry) => `${entry.name ?? "?"}${entry.defer_loading === true ? "*" : ""}`);
  return [
    `${messages.length} msgs [${messages.map(messageShape).join(" ")}]`,
    `images ${imageCount(body)}`,
    `tool_use ${text.includes('"type":"tool_use"') ? "yes" : "no"}`,
    `tool_result ${text.includes('"type":"tool_result"') ? "yes" : "no"}`,
    `system ${bytes(body.system).length} B`,
    `tools (${tools.length}, * deferred) ${tools.join(",")}`,
  ].join("; ");
}

/** The transcript a chat's turns wrote, as entry types, roles and block types. */
function transcriptShape(sessionFile: string): string {
  if (!fs.existsSync(sessionFile)) {
    return "no transcript";
  }
  return fs
    .readFileSync(sessionFile, "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.trim())
    .map((line) => {
      const entry = asRecord(JSON.parse(line));
      const type = typeof entry?.type === "string" ? entry.type : "?";
      const custom = typeof entry?.customType === "string" ? `/${entry.customType}` : "";
      return entry?.message ? `${type}:${messageShape(entry.message)}` : `${type}${custom}`;
    })
    .join(" ");
}

/** Undefined when the two tool arrays match in bytes, else where they part, by name and deferral. */
function toolsDiff(previous: AnthropicBody, next: AnthropicBody): string | undefined {
  const before = previous.tools ?? [];
  const after = next.tools ?? [];
  if (bytes(before) === bytes(after)) {
    return undefined;
  }
  const index = before.findIndex((entry, i) => bytes(entry) !== bytes(after[i]));
  const at = index === -1 ? before.length : index;
  const label = (entry: AnthropicTool | undefined) =>
    entry ? `${entry.name ?? "?"}${entry.defer_loading === true ? " (deferred)" : ""}` : "nothing";
  const where = `tools part at index ${at} of ${before.length}/${after.length}`;
  return `${where}: ${label(before[at])} became ${label(after[at])}`;
}

function systemDiff(previous: AnthropicBody, next: AnthropicBody): string | undefined {
  const before = bytes(previous.system);
  const after = bytes(next.system);
  if (before === after) {
    return undefined;
  }
  let at = 0;
  while (at < before.length && before[at] === after[at]) {
    at += 1;
  }
  return `system parts at byte ${at} of ${before.length}/${after.length}`;
}

function messagesDiff(previous: AnthropicBody, next: AnthropicBody): string | undefined {
  const before = previous.messages ?? [];
  const after = next.messages ?? [];
  const index = before.findIndex((message, i) => bytes(message) !== bytes(after[i]));
  if (index === -1) {
    return undefined;
  }
  const where = `message ${index} of ${before.length} changed`;
  return `${where}: ${messageShape(before[index])} became ${messageShape(after[index])}`;
}

/** Script the harness's next replies, for requests that carry no session header. */
function script(steps: Array<Record<string, unknown>>): void {
  testHarnessServerState()?.setScenario("default", { steps } as never);
}

function scriptRemaining(): number {
  return testHarnessServerState()?.getScenario("default")?.remaining ?? 0;
}

describe("a chat's turns through the real attempt keep the Anthropic cached prefix", () => {
  let config: PlayerOneConfig;
  let pluginRegistry: { registry: PluginRegistry; key: string } | undefined;
  const timings: Array<{ runId: string; ms: number; requests: number }> = [];

  type Chat = { sessionId: string; sessionKey: string; sessionFile: string; trail: string[] };

  function session(name: string, index: number): Chat {
    return {
      sessionId: `00000000-0000-4000-8000-0000000c${String(index).padStart(4, "0")}`,
      sessionKey: `agent:${AGENT_ID}:aa:cache-prefix-${name}`,
      sessionFile: path.join(sessionsDir, `cache-prefix-${name}.jsonl`),
      trail: [],
    };
  }

  /** What a failure in this chat prints: every turn's requests and run end, then the transcript. */
  function evidence(chat: Chat): string {
    return `\n  ${chat.trail.join("\n  ")}\n  transcript: ${transcriptShape(chat.sessionFile)}`;
  }

  /**
   * The cached prefix `next` must repeat from `previous`, in bytes: its tools,
   * its system blocks and every message `previous` carried. A failure says
   * where they part, by shape.
   */
  function expectPrefixKept(
    chat: Chat,
    label: string,
    previous: AnthropicBody | undefined,
    next: AnthropicBody | undefined,
  ): void {
    expect(previous, `${label}: the earlier request was never sent${evidence(chat)}`).toBeDefined();
    expect(next, `${label}: the later request was never sent${evidence(chat)}`).toBeDefined();
    if (!previous || !next) {
      return;
    }
    const earlier = (previous.messages ?? []).length;
    const later = (next.messages ?? []).length;
    expect(
      later,
      `${label}: the later request carries ${later} messages and the earlier ${earlier}; ` +
        `it must carry every earlier one and more${evidence(chat)}`,
    ).toBeGreaterThan(earlier);
    expect(toolsDiff(previous, next), `${label}: the tools must not change${evidence(chat)}`).toBeUndefined();
    expect(systemDiff(previous, next), `${label}: the system prompt must not change${evidence(chat)}`).toBeUndefined();
    expect(
      messagesDiff(previous, next),
      `${label}: every earlier message must go out again as it was${evidence(chat)}`,
    ).toBeUndefined();
  }

  /** Runs one turn of a chat and returns the Anthropic requests it sent, in order. */
  async function turn(
    chat: Chat,
    runId: string,
    input: Pick<RunParams, "prompt"> & Partial<RunParams>,
  ): Promise<AnthropicBody[]> {
    const before = allBodies().length;
    const startedAt = Date.now();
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
      sessionId: chat.sessionId,
      sessionKey: chat.sessionKey,
      sessionFile: chat.sessionFile,
      runId,
      ...input,
    } as RunParams);
    const sent = allBodies().slice(before);
    timings.push({ runId, ms: Date.now() - startedAt, requests: sent.length });
    const meta = result.meta;
    chat.trail.push(
      `${runId}: run ended stopReason=${meta.stopReason ?? "-"} aborted=${meta.aborted === true} ` +
        `error=${meta.error ? "yes" : "no"}; ${sent.length} request(s)`,
      ...sent.map((body, index) => `${runId} request ${index + 1}: ${requestShape(body)}`),
    );
    expect(meta.error ?? null, `${runId}: the run must end without an error${evidence(chat)}`).toBeNull();
    expect(sent.length, `${runId}: the run must send a request${evidence(chat)}`).toBeGreaterThan(0);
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
    // Once, for every turn: the plugin hook cache is keyed by this object.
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

  // Runs before the global setup's own afterEach, which swaps the registry for its stub.
  afterEach(() => {
    const registry = getActivePluginRegistry();
    const key = getActivePluginRegistryKey();
    if (registry && key) {
      pluginRegistry = { registry, key };
    }
    testHarnessServerState()?.deleteScenario("default");
  });

  afterAll(async () => {
    const lines = timings.map((entry) => `${entry.runId} ${entry.ms} ms (${entry.requests} req)`);
    console.info(`[cache-prefix] turn times: ${lines.join("; ")}`);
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
      const chat = session("ordinary", 1);
      const [first] = await turn(chat, "ordinary-1", { prompt: "first question" });
      const [second] = await turn(chat, "ordinary-2", { prompt: "second question" });

      // The request is the real catalogue row's, on the Anthropic wire, with a
      // tool array and a system prompt worth comparing.
      const seen = evidence(chat);
      expect(first?.model, `the request names the catalogue model${seen}`).toBe(MODEL);
      expect((first?.tools ?? []).length, `the request carries tools${seen}`).toBeGreaterThan(0);
      expect(bytes(first?.system).length, `the request carries the system prompt${seen}`).toBeGreaterThan(1_000);
      expectPrefixKept(chat, "ordinary-2 after ordinary-1", first, second);
    },
    CASE_BUDGET_MS,
  );

  it(
    "a system-entry turn sends the history an ordinary turn sends, an answered image as the marker",
    async () => {
      const chat = session("system-entry", 2);
      const [withImage] = await turn(chat, "system-entry-1", {
        prompt: "what is in this picture?",
        images: [{ type: "image", data: PNG_1X1, mimeType: "image/png" }],
      });
      const [ordinary] = await turn(chat, "system-entry-2", { prompt: "thanks" });
      const systemEntryRequests = await turn(chat, "system-entry-3", {
        prompt: "a system notice",
        inputSystemEntry: {
          type: "system-notice",
          text: "The nightly index rebuild finished.",
          idempotencyKey: "cache-prefix-system-notice-1",
        },
      });
      const systemEntry = systemEntryRequests.at(-1);

      // The image went to the model once, and the ordinary turn after the
      // answer sent the marker in its place: the history to keep.
      expect(imageCount(withImage), `the image turn sends its image${evidence(chat)}`).toBeGreaterThan(0);
      expect(imageCount(ordinary), `the ordinary turn after the answer sends no image${evidence(chat)}`).toBe(0);
      expect(
        JSON.stringify(ordinary?.messages ?? []).includes(PRUNED_HISTORY_IMAGE_MARKER),
        `the ordinary turn sends the prune marker where the answered image was${evidence(chat)}`,
      ).toBe(true);
      // The system-entry turn sends that same history, and the same tools and
      // system prompt, so it reads the ordinary turn's cache.
      expect(imageCount(systemEntry), `the system-entry turn sends no image${evidence(chat)}`).toBe(0);
      expectPrefixKept(chat, "system-entry-3 after system-entry-2", ordinary, systemEntry);
    },
    CASE_BUDGET_MS,
  );

  it(
    "a repeat tools_load of a tool the session already holds changes nothing on the next request",
    async () => {
      const chat = session("tools-load", 3);
      // The session holds the tool before its first run and nothing in the
      // transcript reveals it, as a pin or a delivery writes the row: the
      // request sends it immediate.
      await mutateSessionStoreEntry({
        storePath: resolveStorePath(config.session?.store, { agentId: AGENT_ID }),
        sessionKey: chat.sessionKey,
        mutate: (existing) => ({
          ...existing,
          sessionId: chat.sessionId,
          sessionFile: chat.sessionFile,
          updatedAt: Date.now(),
          loadedTools: [HELD_TOOL],
        }),
      });
      script([
        { type: "tool_call", name: "tools_load", arguments: { tools: [HELD_TOOL] } },
        { type: "text", text: "ok" },
      ]);
      const [beforeLoad, afterLoad] = await turn(chat, "tools-load-1", { prompt: `load ${HELD_TOOL} please` });
      const remaining = scriptRemaining();
      const [nextTurn] = await turn(chat, "tools-load-2", { prompt: "and now?" });

      const names = (beforeLoad?.tools ?? []).map((entry) => entry.name);
      const seen = evidence(chat);
      expect(names, `the request offers tools_load, which the scripted reply calls${seen}`).toContain("tools_load");
      expect(names, `the request carries the held ${HELD_TOOL}${seen}`).toContain(HELD_TOOL);
      expect(
        tool(beforeLoad, HELD_TOOL)?.defer_loading === true,
        `the held ${HELD_TOOL} goes out immediate before the load${evidence(chat)}`,
      ).toBe(false);
      expect(
        remaining,
        `both scripted replies are used: the tools_load call and the answer after its result${evidence(chat)}`,
      ).toBe(0);
      // The load's own result is the notice; the request after it, and the
      // next turn's, keep the tools, the system prompt and the history.
      expectPrefixKept(chat, "tools-load-1 request 2 after request 1", beforeLoad, afterLoad);
      expectPrefixKept(chat, "tools-load-2 after tools-load-1", afterLoad, nextTurn);
    },
    CASE_BUDGET_MS,
  );

  it(
    "a pending large upload leaves the system prompt as it was",
    async () => {
      const chat = session("upload", 4);
      const workspaceId = "cache-prefix-upload";
      const [before] = await turn(chat, "upload-1", { prompt: "first question" });
      try {
        // An archive counts at any size.
        const recorded = maybeRecordUpload({
          workspaceId,
          workspaceRoot: workspaceDir,
          path: "uploads/bundle.zip",
          sizeBytes: 1,
        });
        expect(recorded, "the tracker records a .zip of any size").toBe(true);
        const [pending] = await turn(chat, "upload-2", { prompt: "I sent you a file" });

        expect(
          JSON.stringify(pending?.messages ?? []).includes("UPLOADED_FILES"),
          `the upload reaches the model, in the request's tail${evidence(chat)}`,
        ).toBe(true);
        expect(
          before && pending ? systemDiff(before, pending) : "a request is missing",
          `the system prompt is the same with the upload pending${evidence(chat)}`,
        ).toBeUndefined();
        expectPrefixKept(chat, "upload-2 after upload-1", before, pending);
      } finally {
        clearLargeUploads(workspaceId);
      }
    },
    CASE_BUDGET_MS,
  );
});

function tool(body: AnthropicBody | undefined, name: string): AnthropicTool | undefined {
  return (body?.tools ?? []).find((entry) => entry.name === name);
}
