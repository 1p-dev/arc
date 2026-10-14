import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { afterEach, describe, expect, it } from "vitest";
import type { InputProvenance } from "../../../sessions/input-provenance.js";
import { createTestModelRuntime } from "../../test-helpers/pi-test-model-runtime.js";
import { resolveAttemptPromptOptions } from "./attempt-prompt-isolation.js";

/**
 * The agent library's own slash layer, on the real library, and whose text it
 * may act on (#773).
 *
 * pi reads a prompt that starts with `/` as a command of its own: `/skill:<name>`
 * inlines a skill file it discovered, `/<name>` expands a prompt template. The
 * embedded attempt hands every turn's prompt to it through
 * `resolveAttemptPromptOptions`, so this drives that helper's answer through a
 * real `AgentSession` and reads what the model was actually sent. The operator
 * cases are the controls: they prove the layer is live in this version of the
 * library, without which the peer cases would pass for nothing.
 */

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const model: Model<"openai-completions"> = {
  id: "probe-model",
  name: "Probe model",
  api: "openai-completions",
  provider: "probe-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

const REMOTE_PEER: InputProvenance = {
  kind: "remote_peer",
  sourceChannel: "a2a",
  remoteAuthor: { kind: "agent", displayName: "Rae", peerId: "peer-acme" },
};

const OPERATOR: InputProvenance = { kind: "external_user", sourceChannel: "webchat" };

/** An app's turn on `/v1/chat/completions`, as `gateway/http-api-provenance.ts` writes it. */
const API_APP: InputProvenance = { kind: "external_user", sourceChannel: "openai-http", app: { name: "Raycast" } };

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function stopMessage(): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    stopReason: "stop",
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    timestamp: 2,
  };
}

function lastUserText(messages: ReadonlyArray<{ role?: string; content?: unknown }>): string {
  const user = messages.findLast((message) => message.role === "user");
  const content = user?.content;
  if (typeof content === "string") {
    return content;
  }
  return Array.isArray(content)
    ? content
        .filter((block): block is { type: "text"; text: string } => block?.type === "text")
        .map((block) => block.text)
        .join("\n")
    : "";
}

/**
 * A session whose agent directory holds one skill and one prompt template, both
 * named `probe`: the user-level places the library discovers with no project
 * trust, as Player One's embedded resource loader leaves them on.
 */
async function sendThroughRealPi(text: string, inputProvenance: InputProvenance | undefined): Promise<string> {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-pi-slash-agent-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-pi-slash-cwd-"));
  tempDirs.push(agentDir, cwd);
  fs.mkdirSync(path.join(agentDir, "skills", "probe"), { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "skills", "probe", "SKILL.md"),
    "---\nname: probe\ndescription: A probe skill.\n---\nPROBE SKILL BODY\n",
  );
  fs.mkdirSync(path.join(agentDir, "prompts"), { recursive: true });
  fs.writeFileSync(path.join(agentDir, "prompts", "probe.md"), "PROBE TEMPLATE $1\n");

  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noThemes: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime: (await createTestModelRuntime(model)).runtime,
    model,
    tools: [],
    resourceLoader,
    sessionManager: SessionManager.inMemory("pi-slash-layer"),
    settingsManager,
  });
  let sent = "";
  const streamFn: StreamFn = (_model, context) => {
    sent = lastUserText(context.messages);
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "stop", message: stopMessage() });
    stream.end();
    return stream;
  };
  session.agent.streamFunction = streamFn;

  await session.prompt(text, resolveAttemptPromptOptions({ inputProvenance, images: [] }));
  return sent;
}

describe("the agent library's slash layer and a remote peer's text (#773)", () => {
  it("inlines a skill for the operator, which is the layer this guards", async () => {
    const sent = await sendThroughRealPi("/skill:probe hello", OPERATOR);

    expect(sent).toContain("PROBE SKILL BODY");
  });

  it("hands a peer's `/skill:` to the model as the words it sent", async () => {
    const sent = await sendThroughRealPi("/skill:probe hello", REMOTE_PEER);

    expect(sent).toBe("/skill:probe hello");
  });

  it("expands a prompt template for the operator, and never for a peer", async () => {
    expect(await sendThroughRealPi("/probe hello", OPERATOR)).toContain("PROBE TEMPLATE hello");
    expect(await sendThroughRealPi("/probe hello", REMOTE_PEER)).toBe("/probe hello");
  });
});

// An app on /v1 is somebody else speaking too (ruling of 2026-09-24). The
// operator's live voice call reaches the same endpoint with no provenance
// (`gateway/http-api-provenance.ts`) and stays the operator's: it is the control.
describe("the agent library's slash layer and an app's text on /v1", () => {
  it("hands an app's `/skill:` and prompt template to the model as the words it sent", async () => {
    expect(await sendThroughRealPi("/skill:probe hello", API_APP)).toBe("/skill:probe hello");
    expect(
      await sendThroughRealPi("/probe hello", { kind: "external_user", sourceChannel: "openresponses-http" }),
    ).toBe("/probe hello");
  });

  it("still expands for the operator's voice turn, which carries no provenance", async () => {
    expect(await sendThroughRealPi("/skill:probe hello", undefined)).toContain("PROBE SKILL BODY");
  });
});
