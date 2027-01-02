/**
 * The node exec events carry no raw command into the transcript (#682).
 *
 * #682 put the redaction where the approval record is built and #687 covered
 * the copy that leaves the gateway. Neither census listed the node exec events,
 * and they are a durable writer: `handleNodeEvent` turns `exec.started`,
 * `exec.finished` and `exec.denied` into a system entry in the session
 * transcript, which is on disk, in the model's context and in the search index.
 *
 * The `read-685-687` verifier read this on mai on 2026-09-04. The entry it
 * found, verbatim:
 *
 *   [system] Exec denied (node=8b94… id=3267b3bf-…, approval-required):
 *   sh -lc "printf '%s' 'wh_not_a_real_secret_value' | true --key ek_live_0000000000000000000000"
 *
 * and one entry later, from the writer #682 did fix:
 *
 *   [system] Command approval requested: sh -lc "<redacted 84 chars>" [#e1ad009d]
 *
 * (that second line is the rendering of the day; since the 2026-09-08 ruling on
 * approval cards the wrapper reads and only the secret-looking literal and the
 * `ek_` token are taken out, which is what the pins below assert)
 *
 * It fires on every node-host approval flow, because the tool's first
 * `system.run` attempt is always denied before the approval is requested.
 *
 * The fixture below is that command, and the hash pinned here is the one read
 * off the tenant. The last case in this file is the one that matters most: the
 * denied entry and the approval request entry name the same command with the
 * same hash, which is what makes the pair readable to an operator at all.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import type { loadSessionEntry as loadSessionEntryType } from "./session-utils.js";

const buildSessionLookup = (
  sessionKey: string,
  entry: Partial<SessionEntry> = {},
): ReturnType<typeof loadSessionEntryType> => ({
  cfg: { session: { mainKey: "agent:main:main" } } as PlayerOneConfig,
  storePath: "/tmp/sessions.json",
  store: {} as ReturnType<typeof loadSessionEntryType>["store"],
  entry: {
    ...entry,
    sessionId: entry.sessionId ?? `sid-${sessionKey}`,
    updatedAt: entry.updatedAt ?? Date.now(),
  },
  canonicalKey: sessionKey,
  legacyKey: undefined,
  requestedKey: sessionKey,
});

vi.mock("../agents/session-input/system-delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/session-input/system-delivery.js")>()),
  deliverSystemSessionInput: vi.fn(async () => ({ deliveryId: "delivery-1", status: "queued" })),
}));
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: vi.fn(() => ({ session: { mainKey: "agent:main:main" } })),
  STATE_DIR: "/tmp/player-one-state",
}));
vi.mock("../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions.js")>()),
  CURRENT_PLAYER_ONE_SESSION_VERSION: 1,
  updateSessionStore: vi.fn(),
}));
vi.mock("./session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils.js")>()),
  loadSessionEntry: vi.fn((sessionKey: string) => buildSessionLookup(sessionKey)),
}));

vi.mock("../agents/tool-result-mask/secrets.js", () => ({
  vaultAnswered: () => true,
  maskableSecrets: async () => [{ name: "Sample value", value: ["made", "up", "value", "0123456789"].join("-") }],
}));

import { deliverSystemSessionInput } from "../agents/session-input/system-delivery.js";
import type { CliDeps } from "../cli/deps.js";
import type { HealthSummary } from "../commands/health.js";
import type { SystemRunApprovalPlan } from "../infra/exec-approvals.js";
import { hashCommandText } from "../infra/redact-command-text.js";
import { formatExecCommand } from "../infra/system-run-command.js";
import { ExecApprovalManager } from "./exec-approval-manager.js";
import { createExecApprovalHandlers } from "./server-methods/exec-approval.js";
import type { NodeEventContext } from "./server-node-events-types.js";
import { handleNodeEvent } from "./server-node-events.js";

const deliverSystemSessionInputMock = vi.mocked(deliverSystemSessionInput);

/** Both values are made up; they exist to be searched for, not to be secrets. */
const WEBHOOK_SECRET = "wh_not_a_real_secret_value";
const LINE_KEY = "ek_live_0000000000000000000000";
/** What the agent asked for, and what the node echoes back as the plan preview. */
const SHELL_PAYLOAD = `printf '%s' '${WEBHOOK_SECRET}' | true --key ${LINE_KEY}`;
/** What `system.run.prepare` returns, formatted the way the node formats it. */
const PLAN_ARGV = ["sh", "-lc", SHELL_PAYLOAD];
const PLAN_COMMAND_TEXT = formatExecCommand(PLAN_ARGV);
const PLAN_HASH = hashCommandText(PLAN_COMMAND_TEXT);
/** The whole rendering, pinned once: the wrapper reads, the two secrets do not. */
const RENDERED_PLAN = `sh -lc "printf '%s' '<redacted ${WEBHOOK_SECRET.length} chars>' | true --key ek_liv…0000"`;
const SESSION_KEY = "agent:main:dashboard:9c4032cc";
const NODE_ID = "node-1";

function expectNoSecret(subject: string, label: string): void {
  expect(subject, label).not.toContain(WEBHOOK_SECRET);
  expect(subject, label).not.toContain(LINE_KEY);
}

function buildCtx(): NodeEventContext {
  return {
    deps: {} as CliDeps,
    broadcast: () => {},
    nodeSendToSession: () => {},
    nodeSubscribe: () => {},
    nodeUnsubscribe: () => {},
    broadcastVoiceWakeChanged: () => {},
    addChatRun: () => {},
    removeChatRun: () => undefined,
    chatAbortControllers: new Map(),
    chatAbortedRuns: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    dedupe: new Map(),
    agentRunSeq: new Map(),
    getHealthCache: () => null,
    refreshHealthSnapshot: async () => ({}) as HealthSummary,
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: () => {} },
  };
}

async function deliverExecEvent(
  event: "exec.started" | "exec.finished" | "exec.denied",
  payload: Record<string, unknown>,
): Promise<{ text: string; call: unknown }> {
  deliverSystemSessionInputMock.mockClear();
  await handleNodeEvent(buildCtx(), NODE_ID, {
    event,
    payloadJSON: JSON.stringify({ sessionKey: SESSION_KEY, ...payload }),
  });
  const call = deliverSystemSessionInputMock.mock.calls[0]?.[0];
  expect(call, `${event} wrote no session entry`).toBeDefined();
  return { text: String(call.input.text), call };
}

describe("node exec events never write the raw command (#682)", () => {
  beforeEach(() => {
    deliverSystemSessionInputMock.mockClear();
  });

  it("the fixture is the command read on mai, and its rendering is the observed one", () => {
    // Guards the pins below: if the fixture drifts, these fail rather than the
    // assertions quietly changing meaning.
    expect(SHELL_PAYLOAD).toHaveLength(84);
    expect(PLAN_COMMAND_TEXT).toBe(`sh -lc "${SHELL_PAYLOAD}"`);
    // The hash the tenant's own "Command approval requested" entry carried.
    expect(PLAN_HASH).toBe("e1ad009d");
  });

  it("renders the command on exec.denied, the entry every node approval writes first", async () => {
    const { text, call } = await deliverExecEvent("exec.denied", {
      runId: "run-denied",
      command: PLAN_COMMAND_TEXT,
      reason: "approval-required",
    });

    expectNoSecret(text, "exec.denied entry text");
    expectNoSecret(JSON.stringify(call), "exec.denied delivered payload");
    // The redacted form, not merely the absence of the value: the quoted secret
    // becomes a placeholder of its own length, the bare token keeps its shape,
    // and the hash names the command. Since the 2026-09-08 ruling the `sh -lc`
    // wrapper itself reads, because the wrapper is what the operator is being
    // told about and it is not a value.
    expect(text).toBe(
      `Exec denied (node=${NODE_ID} id=run-denied, approval-required): ${RENDERED_PLAN} [#${PLAN_HASH}]`,
    );
    // The decision surface survives: an operator still sees the wrapper and the
    // run id.
    expect(text).toContain("sh -lc");
  });

  it("renders the command on exec.started, which no producer in this repo owns", async () => {
    // `exec.started` is emitted by the companion app, not by this runtime, so
    // the gateway is the only place that can hold the rule for it.
    const { text, call } = await deliverExecEvent("exec.started", {
      runId: "run-started",
      command: PLAN_COMMAND_TEXT,
    });

    expectNoSecret(text, "exec.started entry text");
    expectNoSecret(JSON.stringify(call), "exec.started delivered payload");
    expect(text).toBe(`Exec started (node=${NODE_ID} id=run-started): ${RENDERED_PLAN} [#${PLAN_HASH}]`);
  });

  it("hides a stored value in the output exec.finished reports, also where its cut would fall in it", async () => {
    const value = ["made", "up", "value", "0123456789"].join("-");
    const finished = (output: string, runId: string) =>
      deliverExecEvent("exec.finished", { runId, exitCode: 0, timedOut: false, output });

    const { text, call } = await finished(`read ${value} here`, "run-value");
    expect(text).toContain("read [masked] here");
    expect(JSON.stringify(call)).not.toContain(value);
    expect((await finished(`${"a".repeat(170)} ${value}`, "run-value-cut")).text).not.toContain(value.slice(0, 8));
  });

  it("keeps the command out of exec.finished, whose payload carries it too", async () => {
    const { text, call } = await deliverExecEvent("exec.finished", {
      runId: "run-finished",
      command: PLAN_COMMAND_TEXT,
      exitCode: 0,
      timedOut: false,
      output: "ppid=3711588 host=host.example.com",
    });

    expectNoSecret(text, "exec.finished entry text");
    expectNoSecret(JSON.stringify(call), "exec.finished delivered payload");
    // Control: the entry was built and read. The command is absent because this
    // branch does not print it, not because nothing was written.
    expect(text).toBe(`Exec finished (node=${NODE_ID} id=run-finished, code 0)\nppid=3711588 host=host.example.com`);
  });

  it("renders a bare secret-shaped token when the node sends an unquoted command", async () => {
    // Not every command has a quoted literal. The shape masking is the second
    // half of the renderer and it has to be reached from here too.
    const bare = `player-one-vault import --key ${LINE_KEY}`;
    const { text } = await deliverExecEvent("exec.denied", {
      runId: "run-bare",
      command: bare,
      reason: "allowlist-miss",
    });

    expectNoSecret(text, "bare-token entry text");
    expect(text).toContain("player-one-vault import --key");
    expect(text).toContain("ek_liv");
    expect(text).toContain(`[#${hashCommandText(bare)}]`);
  });

  it("writes nothing extra when the event carries no command", async () => {
    const { text } = await deliverExecEvent("exec.denied", {
      runId: "run-no-command",
      reason: "security=deny",
    });
    expect(text).toBe(`Exec denied (node=${NODE_ID} id=run-no-command, security=deny)`);
  });
});

describe("the denied entry and the approval request name the same command (#682)", () => {
  it("carries the hash the approval request carries, one entry later", async () => {
    // The pair is what an operator reads: `exec.denied` lands first, because the
    // tool's first `system.run` attempt has no approval flags, and
    // `exec.approval.request` follows. Two writers, two renderings; if the
    // hashes disagreed the pair would be unreadable.
    const denied = await deliverExecEvent("exec.denied", {
      runId: "run-pair",
      command: PLAN_COMMAND_TEXT,
      reason: "approval-required",
    });

    const manager = new ExecApprovalManager();
    const entries: Array<{ text: string }> = [];
    const handlers = createExecApprovalHandlers(manager, {
      appendSystemEntry: (async (params: unknown) => {
        entries.push(params as { text: string });
        return { ok: true };
      }) as never,
    });
    const plan: SystemRunApprovalPlan = {
      argv: [...PLAN_ARGV],
      cwd: null,
      commandText: PLAN_COMMAND_TEXT,
      commandPreview: SHELL_PAYLOAD,
      agentId: "main",
      sessionKey: SESSION_KEY,
    };
    void (handlers["exec.approval.request"]({
      params: {
        host: "node",
        nodeId: NODE_ID,
        systemRunPlan: plan,
        sessionKey: SESSION_KEY,
        agentId: "main",
        twoPhase: true,
        timeoutMs: 5_000,
      },
      respond: () => {},
      context: {
        broadcast: () => {},
        hasExecApprovalClients: () => true,
        logGateway: { warn: () => {}, error: () => {} },
      },
      client: { connId: "c1", connect: { client: { id: "test-client" } } },
    } as never) as Promise<void>);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const requested = entries.find((entry) => entry.text.includes("Command approval requested"));
    expect(requested, "the approval request wrote no entry").toBeDefined();
    expectNoSecret(requested!.text, "approval request entry text");

    const tagOf = (text: string): string | undefined => text.match(/\[#([0-9a-f]{8})\]/)?.[1];
    expect(tagOf(denied.text)).toBe(tagOf(requested!.text));
    expect(tagOf(denied.text)).toBe(PLAN_HASH);

    const [pending] = manager.listPending();
    manager.resolve(pending.id, "deny", "test");
  });
});
