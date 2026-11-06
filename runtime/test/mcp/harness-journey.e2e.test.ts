/**
 * Player One MCP end to end: a coding harness, on the real MCP client, against one
 * real Player One instance (private-repo/1p/plans/easy-mcp/PLAN.md, lane 5).
 *
 * The harness here is `@modelcontextprotocol/sdk`'s own `Client` over
 * `StreamableHTTPClientTransport`, posting to the instance's `/mcp` with
 * `Authorization: Bearer <key>`: byte for byte what Claude Code, Codex or
 * Cursor send. Nothing between it and the gateway is doubled. The steps run in
 * the order a person meets them:
 *
 *   1. the operator makes a harness key (`apikeys.create`, mcp scopes);
 *   2. the key lists exactly its own tools, and `setup` names the key and hands
 *      over the Player One skill, byte-identical to the shipped file, with its version;
 *   3. `agents_list` names the main agent;
 *   4. `chat_start` is answered by the agent, and `chat_read` after the cursor
 *      shows the reply, with the harness's own message labelled as the harness;
 *   5. a decision the operator raised is listed, answered by the harness, and
 *      recorded on the operator's side as answered `via: "mcp"` by it;
 *   6. an agent leaves work for the harness with the real `message` tool,
 *      `inbox` returns it, the harness answers with `chat_send`, and the agent
 *      that asked is woken by an answer it sees as the harness's;
 *   7. once the key is revoked, the next `/mcp` request is 401.
 *
 * ## Fixtures
 *
 * One FULL-boot instance from `test/a2a`'s fixture (a minimal boot registers no
 * model provider), with the scripted `player-one-test-harness` provider on a port of
 * its own, so no model is called over the network. The main agent is written
 * into the config with the harness model, because `chat_start` creates its
 * chat and sends in one call: there is no moment to patch a model onto that
 * session before its first turn. Every reply the test waits for is a string no
 * model could produce, scripted per chat or, for the chat `chat_start` mints,
 * as the provider's default.
 *
 * ## No blocking reads
 *
 * The MCP server has no waiting read (decision 9), so every "wait" here is a
 * bounded poll of an ordinary tool at `POLL_MS`, advancing the cursor the
 * previous read returned. `POLL_MS` also keeps the journey inside the key's
 * per-minute request budget (`MCP_BUDGET`), which counts loopback too.
 *
 * ## Cost
 *
 * The full boot dominates: about 80 s cold, then the boot's own skills-sync,
 * which `waitForResponsiveInstance` waits out. The journey itself is four
 * scripted turns and a few dozen tool calls.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { McpScope } from "../../src/canon/api-key-scopes.js";
import { toolsForScopes } from "../../src/mcp-server/caller.js";
import { readHarnessSkillVersion } from "../../src/mcp-server/harness-skill.js";
import { MCP_TOOLS } from "../../src/mcp-server/tools/index.js";
import {
  clearHarnessState,
  HARNESS_RESPONSES_MODEL,
  type HarnessProvider,
  putHarnessScenario,
  readHarnessRequests,
  reserveHarnessProvider,
  waitForAssistantText,
  waitForResponsiveInstance,
} from "../a2a/harness-provider.js";
import { type PlayerOneInstance, startPlayerOneInstance, waitForProvisionedAgent } from "../a2a/player-one-instance.js";
import { scaleTestTimeout } from "../helpers/timeout-scale.js";

const BOOT_TIMEOUT_MS = scaleTestTimeout(420_000);
const SETUP_TIMEOUT_MS = scaleTestTimeout(1_200_000);
const STEP_TIMEOUT_MS = scaleTestTimeout(600_000);
/** How long a poll may wait for a turn or a row. A bound on failure, not the expected time. */
const WAIT_DEADLINE_MS = scaleTestTimeout(300_000);
/** One MCP request's own bound: a full boot's skills-sync can stall the loop for a while. */
const MCP_REQUEST_TIMEOUT_MS = scaleTestTimeout(240_000);
/** The inbox shows a row once it is two seconds old, and each poll is one request of the key's budget. */
const POLL_MS = 2_000;

/** The shipped Player One skill, spelled from here rather than resolved the way the server resolves it. */
const SKILL_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "assets",
  "docs",
  "mcp-harness",
  "SKILL.md",
);

const MAIN_AGENT_ID = "main";
const KEY_NAME = "Claude Code (e2e)";
/** No `mcp.owner`: this journey is the non-owner default. No notify or memory: their absence is asserted. */
const KEY_SCOPES: McpScope[] = ["mcp.read", "mcp.chat", "mcp.decide"];
/**
 * How a harness row is named in `chat_read` and the inbox (the model's tag,
 * without brackets and without the contact handle). The contract lane 4
 * published in private-repo/1p/plans/easy-mcp/details/build-log.md.
 */
const HARNESS_SPEAKER = `agent "${KEY_NAME}" via MCP, not the operator`;
/**
 * The `message` tool as the model is shown it: the core id is `message`, and
 * the runtime registers it under the `oc_` prefix
 * (docs/technical/reference/tools.md).
 */
const MESSAGE_TOOL = "oc_message";

type ToolReply<T> = { text: string; structured: T };
type HarnessKey = { id: string; token: string; contactId: string };
type ChatRow = { seq?: number; speaker: string; text: string };
type ChatReadResult = { chat: string; cursor: number; more: boolean; messages: ChatRow[] };
type SentResult = { chat: string; status: string; cursor: number };
type InboxRow = { chat: string; agent: string; speaker: string; text: string; seq: number; ts: number };
type InboxResult = { messages: InboxRow[]; cursor: string; more: boolean };
type SetupResult = {
  you: { name: string; contact: string | null; scopes: string[]; owner: boolean };
  tools: string[];
  instance: { url: string | null; mcpUrl: string | null; playerOneVersion: string };
  skill: { name: string; version: string; sha256: string; text: string };
};

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return typeof error === "string" ? error : JSON.stringify(error);
}

/** Every string anywhere in a value: what a captured request handed the model, whatever the wire's shape. */
function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      stringsIn(item, out);
    }
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) {
      stringsIn(item, out);
    }
  }
  return out;
}

/** The tag the model reads before a harness's words, with or without the contact's tick and handle. */
function carriesHarnessTag(text: string): boolean {
  return text.includes(`[agent "${KEY_NAME}" via MCP`) && text.includes(", not the operator]");
}

describe("a coding harness on Player One's MCP server", () => {
  let instance: PlayerOneInstance;
  let harness: HarnessProvider;
  let client: Client | undefined;
  let key: HarnessKey | undefined;
  const nonce = randomUUID().slice(0, 8);

  beforeAll(async () => {
    harness = await reserveHarnessProvider();
    instance = await startPlayerOneInstance({
      name: "mcp",
      // The harness provider registers into the model catalogue during boot.
      boot: "full",
      startTimeoutMs: BOOT_TIMEOUT_MS,
      env: ({ httpUrl }) => ({ PLAYER_ONE_GATEWAY_PUBLIC_URL: httpUrl, ...harness.env }),
      config: { agents: { list: [{ id: MAIN_AGENT_ID, default: true, model: HARNESS_RESPONSES_MODEL }] } },
    });
    // Provisioning writes the config and the watcher reloads it; `general` in
    // the roster is the sign that has happened. Then the boot's skills-sync,
    // which blocks the loop for minutes after `/healthz` first answers.
    await waitForProvisionedAgent(instance);
    await waitForResponsiveInstance(instance);
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    await instance?.stop();
  }, 120_000);

  function requireKey(): HarnessKey {
    if (!key) {
      throw new Error("step 1 made no key, so nothing after it can run");
    }
    return key;
  }

  function requireClient(): Client {
    if (!client) {
      throw new Error("step 2 connected no MCP client, so nothing after it can run");
    }
    return client;
  }

  async function connectHarness(token: string): Promise<Client> {
    const connected = new Client({ name: "player-one-mcp-e2e", version: "1.0.0" });
    await connected.connect(
      new StreamableHTTPClientTransport(new URL(`${instance.httpUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
      { timeout: MCP_REQUEST_TIMEOUT_MS },
    );
    return connected;
  }

  /** One tool call as the harness makes it. A tool error fails the step with the tool's own words. */
  async function callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<ToolReply<T>> {
    const result = await requireClient().callTool({ name, arguments: args }, undefined, {
      timeout: MCP_REQUEST_TIMEOUT_MS,
    });
    const content = Array.isArray(result.content) ? (result.content as Array<{ type?: string; text?: string }>) : [];
    const text = content
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("\n");
    if (result.isError) {
      throw new Error(`${name} answered an error: ${text}`);
    }
    return { text, structured: result.structuredContent as T };
  }

  /** Poll until `probe` finds something, at `POLL_MS`, for at most `WAIT_DEADLINE_MS`. */
  async function eventually<T>(
    what: string,
    probe: () => Promise<T | undefined>,
    explain?: () => Promise<string>,
  ): Promise<T> {
    const until = Date.now() + WAIT_DEADLINE_MS;
    let last = "never probed";
    while (Date.now() < until) {
      try {
        const found = await probe();
        if (found !== undefined) {
          return found;
        }
        last = "not there yet";
      } catch (error) {
        last = describeError(error);
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    const detail = explain ? `\n${await explain()}` : "";
    throw new Error(`${what}: not within ${WAIT_DEADLINE_MS} ms; last: ${last}${detail}`);
  }

  /**
   * What the provider was asked for one chat, and the tail of the last request.
   * A turn that never reached the provider and one whose tool call failed look
   * the same from the chat; the capture tells them apart.
   */
  async function describeTraffic(sessionKey: string): Promise<string> {
    const tail = [...instance.stderr.slice(-6), ...instance.stdout.slice(-6)].join("\n");
    try {
      const captures = await readHarnessRequests({ origin: harness.origin, key: sessionKey });
      if (captures.length === 0) {
        return `the harness provider was never asked for ${sessionKey}\nchild tail:\n${tail}`;
      }
      const last = JSON.stringify(captures.at(-1)?.body ?? {});
      return `the harness provider served ${captures.length} request(s) for ${sessionKey}; the last one ends:\n${last.slice(-1200)}\nchild tail:\n${tail}`;
    } catch (error) {
      return `harness captures unreadable: ${describeError(error)}\nchild tail:\n${tail}`;
    }
  }

  /** The chat as stored, one line per row: role, provenance kind and the start of the text. */
  async function describeTranscript(sessionKey: string): Promise<string> {
    try {
      const history = await instance.rpc<{ messages?: Array<Record<string, unknown>> }>("chat.history", {
        sessionKey,
        limit: 20,
      });
      return JSON.stringify(
        (history.messages ?? []).map((message) => ({
          role: message.role,
          provenance: (message.provenance as { kind?: unknown } | undefined)?.kind,
          text: stringsIn(message.content).join(" ").slice(0, 160),
        })),
      );
    } catch (error) {
      return `unreadable: ${describeError(error)}`;
    }
  }

  /** Whether the model serving `sessionKey` was handed `words` under the harness's tag. */
  async function modelSawFromHarness(sessionKey: string, words: string): Promise<boolean> {
    const captures = await readHarnessRequests({ origin: harness.origin, key: sessionKey });
    return captures.some((capture) =>
      stringsIn(capture.body).some((text) => text.includes(words) && carriesHarnessTag(text)),
    );
  }

  it(
    "1. the operator makes a harness key with the mcp scopes this journey uses",
    async () => {
      const created = await instance.rpc<{
        record?: { id?: string; scopes?: string[]; contactId?: string | null };
        token?: string;
        contactId?: string;
      }>("apikeys.create", { name: KEY_NAME, scopes: KEY_SCOPES });
      expect(created.token).toMatch(/^ek_/);
      expect((created.record?.scopes ?? []).toSorted()).toEqual(KEY_SCOPES.toSorted());
      // A harness key is also the contact it speaks as.
      expect(created.contactId).toBeTruthy();
      expect(created.record?.contactId).toBe(created.contactId);
      key = { id: created.record?.id ?? "", token: created.token ?? "", contactId: created.contactId ?? "" };
      expect(key.id).toMatch(/^ak_/);
    },
    STEP_TIMEOUT_MS,
  );

  it(
    "2. the key lists only its own tools, and setup names the key and hands over the Player One skill",
    async () => {
      client = await connectHarness(requireKey().token);

      const listed = await requireClient().listTools(undefined, { timeout: MCP_REQUEST_TIMEOUT_MS });
      const names = listed.tools.map((tool) => tool.name).toSorted();
      const expected = toolsForScopes(MCP_TOOLS, KEY_SCOPES)
        .map((tool) => tool.name)
        .toSorted();
      expect(names).toEqual(expected);
      expect(names).toEqual(
        expect.arrayContaining([
          "setup",
          "agents_list",
          "chats_list",
          "chat_read",
          "decisions_list",
          "inbox",
          "chat_start",
          "chat_send",
          "decision_answer",
        ]),
      );
      for (const withheld of ["notify_operator", "memory_search", "memory_read"]) {
        expect(names, `${withheld} is outside this key's scopes`).not.toContain(withheld);
      }

      const setup = await callTool<SetupResult>("setup");
      expect(setup.structured.you.name).toBe(KEY_NAME);
      expect(setup.structured.you.owner).toBe(false);
      expect(setup.structured.you.scopes.toSorted()).toEqual(KEY_SCOPES.toSorted());
      expect(setup.structured.tools.toSorted()).toEqual(names);
      expect(setup.structured.instance.mcpUrl).toBe(`${instance.httpUrl}/mcp`);

      // The skill, byte for byte the shipped file, and its version from that
      // file's own front matter.
      const shipped = fs.readFileSync(SKILL_PATH, "utf8");
      const version = readHarnessSkillVersion(shipped);
      expect(version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(setup.structured.skill.name).toBe("player-one");
      expect(setup.structured.skill.text).toBe(shipped);
      expect(setup.structured.skill.version).toBe(version);
      expect(setup.text).toContain(shipped);
      // The version a harness checks against, without calling anything.
      expect(requireClient().getInstructions()).toContain(version ?? "a version");
    },
    STEP_TIMEOUT_MS,
  );

  it(
    "3. agents_list names the main agent",
    async () => {
      const listed = await callTool<{ agents: Array<{ id: string; name: string; default: boolean }> }>("agents_list");
      expect(listed.structured.agents).toContainEqual(expect.objectContaining({ id: MAIN_AGENT_ID, default: true }));
    },
    STEP_TIMEOUT_MS,
  );

  it(
    "4. a chat the harness starts is answered, and its own message reads as the harness, not the operator",
    async () => {
      const ask = `mcp-e2e-start-${nonce}`;
      const answer = `mcp-e2e-reply-${nonce}`;
      // `chat_start` mints the chat's key and sends in one call, so the reply
      // cannot be scripted against the chat. It is scripted as the default,
      // which every request without a scenario of its own claims: several
      // identical copies, because auto-titling claims from it too
      // (`test/a2a/teammate-journey.e2e.test.ts` found that the hard way).
      await putHarnessScenario({
        origin: harness.origin,
        key: "default",
        steps: Array.from({ length: 6 }, () => ({ type: "text" as const, text: answer })),
      });
      const started = await callTool<SentResult>("chat_start", {
        agent: MAIN_AGENT_ID,
        message: `Please repeat ${ask} back to me.`,
      });
      const chat = started.structured.chat;
      expect(chat.startsWith(`agent:${MAIN_AGENT_ID}:aa:`)).toBe(true);
      expect(["started", "queued"]).toContain(started.structured.status);
      expect(Number.isInteger(started.structured.cursor)).toBe(true);

      const rows: ChatRow[] = [];
      let cursor = started.structured.cursor;
      const reply = await eventually(
        "the agent's reply after the chat_start cursor",
        async () => {
          const page = await callTool<ChatReadResult>("chat_read", { chat, after: cursor });
          cursor = page.structured.cursor;
          rows.push(...page.structured.messages);
          return rows.find((row) => row.speaker === "Agent" && row.text.includes(answer));
        },
        async () =>
          `chat_read rows after cursor ${started.structured.cursor}: ${JSON.stringify(rows)}\n` +
          `stored transcript: ${await describeTranscript(chat)}\n${await describeTraffic(chat)}`,
      );
      await clearHarnessState({ origin: harness.origin, key: "default" });

      const own = rows.find((row) => row.speaker !== "Agent" && row.text.includes(ask));
      expect(own, "the harness's own message is in the rows after the cursor").toBeDefined();
      expect(own?.speaker).toBe(HARNESS_SPEAKER);
      expect(own?.speaker).not.toBe("User");
      expect(rows.indexOf(own as ChatRow)).toBeLessThan(rows.indexOf(reply));

      // And the agent was told who said it: its model read the harness's tag.
      expect(await modelSawFromHarness(chat, ask)).toBe(true);
    },
    STEP_TIMEOUT_MS,
  );

  it(
    "5. a decision the operator raised is answered by the harness, and recorded as the harness's answer",
    async () => {
      const question = `mcp-e2e-decision-${nonce}: ship the release?`;
      const asked = await instance.rpc<{ requestId?: string }>("operator.ask", {
        question,
        context: "Raised by the MCP end-to-end journey.",
      });
      const requestId = asked.requestId ?? "";
      expect(requestId).toBeTruthy();

      const pending = await callTool<{ decisions: Array<{ id: string; question: string }> }>("decisions_list");
      expect(pending.structured.decisions).toContainEqual(expect.objectContaining({ id: requestId, question }));

      const answered = await callTool<{ id: string; answered: boolean }>("decision_answer", {
        id: requestId,
        answer: "yes",
      });
      expect(answered.structured).toMatchObject({ id: requestId, answered: true });

      // The operator's side: answered, and by the harness through MCP, never
      // as the operator.
      const { request } = await instance.rpc<{ request?: Record<string, unknown> }>("operator.getRequest", {
        requestId,
      });
      expect(request).toMatchObject({
        status: "answered",
        answer: "yes",
        answeredVia: "mcp",
        answeredFrom: { senderId: requireKey().contactId, displayName: KEY_NAME },
      });

      const after = await callTool<{ decisions: Array<{ id: string }> }>("decisions_list");
      expect(after.structured.decisions.map((decision) => decision.id)).not.toContain(requestId);
    },
    STEP_TIMEOUT_MS,
  );

  it(
    "6. an agent leaves work in the harness's inbox, and the answer lands in that agent's chat as the harness",
    async () => {
      const harnessKey = requireKey();
      const work = `mcp-e2e-work-${nonce}`;
      const handedOver = `mcp-e2e-handed-over-${nonce}`;
      const answer = `mcp-e2e-answer-${nonce}`;
      const thanks = `mcp-e2e-thanks-${nonce}`;

      // The operator asks the main agent, in a chat of their own, to hand work
      // to the harness. The agent does it the way an agent really does: the
      // `message` tool, channel `mcp`, target the harness's key id.
      const operatorChat = (await instance.rpc<{ key: string }>("sessions.create", { agentId: MAIN_AGENT_ID })).key;
      await putHarnessScenario({
        origin: harness.origin,
        key: operatorChat,
        steps: [
          {
            type: "tool_call",
            name: MESSAGE_TOOL,
            arguments: { action: "send", channel: "mcp", target: harnessKey.id, message: `CI is red on main: ${work}` },
          },
          { type: "text", text: handedOver },
        ],
      });
      await waitForAssistantText({
        instance,
        sessionKey: operatorChat,
        message: "Ask my coding harness to look at the red build.",
        idempotencyKey: `mcp-e2e-operator-${nonce}`,
        contains: handedOver,
        deadlineMs: WAIT_DEADLINE_MS,
        describeFailure: async () => await describeTraffic(operatorChat),
      });

      // The harness watches its inbox, advancing the cursor each read returns.
      const seen: InboxRow[] = [];
      let inboxCursor: string | undefined;
      const readInbox = async (): Promise<void> => {
        const page = await callTool<InboxResult>("inbox", inboxCursor ? { after: inboxCursor } : {});
        inboxCursor = page.structured.cursor || inboxCursor;
        seen.push(...page.structured.messages);
      };
      const left = await eventually(
        "the agent's message in the harness's inbox",
        async () => {
          await readInbox();
          return seen.find((row) => row.text.includes(work));
        },
        async () => await describeTraffic(operatorChat),
      );
      // The chat is the sending agent's own chat with the harness.
      expect(left).toMatchObject({
        chat: `agent:${MAIN_AGENT_ID}:mcp:default:direct:${harnessKey.id.toLowerCase()}`,
        agent: MAIN_AGENT_ID,
        speaker: "Agent",
      });

      // The harness answers into that chat. The answer wakes the agent that
      // asked, whose reply is scripted for that chat.
      await putHarnessScenario({ origin: harness.origin, key: left.chat, steps: [{ type: "text", text: thanks }] });
      const sent = await callTool<SentResult>("chat_send", {
        chat: left.chat,
        message: `Fixed the build: ${answer}`,
        id: `mcp-e2e-answer-${nonce}`,
      });
      expect(sent.structured.chat).toBe(left.chat);
      expect(["started", "queued"]).toContain(sent.structured.status);

      const woke = await eventually(
        "the asking agent's reply to the harness's answer, in the inbox",
        async () => {
          await readInbox();
          return seen.find((row) => row.chat === left.chat && row.text.includes(thanks));
        },
        async () => await describeTraffic(left.chat),
      );
      expect(woke.speaker).toBe("Agent");
      // The harness's own words never come back to it as inbox work.
      expect(seen.some((row) => row.text.includes(answer))).toBe(false);

      // The sending agent's chat holds the answer as the harness speaking: in
      // the compact transcript, in the stored row, and in what its model read.
      const transcript = await callTool<ChatReadResult>("chat_read", { chat: left.chat });
      const answerRow = transcript.structured.messages.find((row) => row.text.includes(answer));
      expect(answerRow?.speaker).toBe(HARNESS_SPEAKER);

      const history = await instance.rpc<{ messages?: Array<Record<string, unknown>> }>("chat.history", {
        sessionKey: left.chat,
        limit: 50,
      });
      const stored = (history.messages ?? []).find(
        (message) => message.role === "user" && stringsIn(message.content).some((text) => text.includes(answer)),
      );
      expect(stored?.provenance).toMatchObject({
        kind: "remote_peer",
        sourceChannel: "mcp",
        remoteAuthor: { kind: "agent", displayName: KEY_NAME, peerId: `mcp:${harnessKey.id}` },
      });
      expect(await modelSawFromHarness(left.chat, answer)).toBe(true);
    },
    STEP_TIMEOUT_MS,
  );

  it(
    "7. a revoked key is refused on the next request",
    async () => {
      const harnessKey = requireKey();
      const revoked = await instance.rpc<{ ok?: boolean }>("apikeys.revoke", { id: harnessKey.id });
      expect(revoked.ok).toBe(true);

      const refused = await fetch(`${instance.httpUrl}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${harnessKey.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(refused.status).toBe(401);
      // The connected client is refused too, on its very next call.
      await expect(requireClient().listTools(undefined, { timeout: MCP_REQUEST_TIMEOUT_MS })).rejects.toMatchObject({
        code: 401,
      });
    },
    STEP_TIMEOUT_MS,
  );
});
