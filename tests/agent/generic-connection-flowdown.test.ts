/**
 * Live agent E2E: connect a deterministic OAuth service, compile a Flowdown
 * app against its semantic connection reference, approve exact use, and prove
 * that two concurrent app requests are admitted through a width-one FIFO.
 *
 * Requires the dedicated mai test project, the loopback receiver and a real
 * LLM. The receiver and gateway must share the runtime-only client secret.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cleanupJob,
  createTestContext,
  expectToolCalled,
  expectToolNotCalled,
  teardownTestContext,
  TraceCollector,
  type TestContext,
  type Trace,
  type TraceEvent,
} from "openclaw-test";
import { permanentlyDeleteTestChats } from "./helpers/chat-trash.js";

const ADAPTER_ID = "easy-test-service";
const CAPABILITY = "scheduler";
const RECEIVER_URL_ENV = "EASY_TEST_CONNECTION_RECEIVER_URL";
const RECEIVER_ORIGIN = (() => {
  const configured = process.env[RECEIVER_URL_ENV]?.trim();
  if (!configured) return "";
  try {
    const parsed = new URL(configured);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error();
    return parsed.toString().replace(/\/+$/u, "");
  } catch {
    throw new Error(`${RECEIVER_URL_ENV} must be a valid HTTP or HTTPS URL`);
  }
})();
const RECEIVER_CONTROL_URL = `${RECEIVER_ORIGIN}/control/state`;
const API_PATH = "/api/v1/availability";
const POLICY_PATH_PREFIX = "/api/v1/";
const FLOW_BINDINGS_ENV = "FLOWDOWN_VAULT_BINDINGS_JSON";
const LIVE_ENABLED = Boolean(RECEIVER_ORIGIN);
const POLL_INTERVAL_MS = 1_000;
const AGENT_TURN_TIMEOUT_MS = 300_000;
const COMPILE_TIMEOUT_MS = 1_200_000;

type JsonRecord = Record<string, unknown>;

type VaultRef = {
  source: "vault";
  provider: "easy";
  id: string;
};

type ConnectionRef = {
  source: "connection";
  provider: "easy";
  adapter: string;
  id: string;
};

type PromptPersist = {
  name: string;
  title?: string;
  description?: string;
  kind?: string;
  tags?: string[];
  aliases?: string[];
  default?: boolean;
};

type PromptField = {
  type: string;
  id: string;
  label: string;
  options?: Array<{ value: string; label: string }>;
  persist?: PromptPersist;
};

type PromptTurn = {
  promptId: string;
  capturePromptId: string;
  fields: PromptField[];
};

type CapturedSecret = {
  receipt: {
    ref: VaultRef;
  };
  persisted?: {
    name: string;
    ref: VaultRef;
    secretRef: VaultRef;
  };
};

type VaultUseRequest = {
  id: string;
  itemId: string;
  projectId?: string;
  principalId?: string;
  agentId?: string;
  consumer: string;
  purpose: string;
  status: string;
  policy: {
    protocol: string;
    transport?: string;
    scheme?: string;
    host?: string;
    port?: number;
    methods?: string[];
    pathPrefixes?: string[];
    injection?: { type?: string };
    allowPrivateNetwork?: boolean;
  };
  limits: {
    maxConcurrentRequests: number;
  };
  bindingId?: string;
};

type VaultUseBinding = {
  id: string;
  itemId: string;
  consumer: string;
  limits: {
    maxConcurrentRequests: number;
  };
  revokedAt?: number;
};

type VaultUseSession = {
  id: string;
  itemId: string;
};

type FlowBuild = {
  id: string;
  workspaceId: string;
  flowName: string;
  status: string;
  shape: string;
  acceptedAt?: string | null;
  entryPointInputSchema?: JsonRecord | null;
  artifact: {
    env?: Record<string, string>;
  };
};

type FlowRun = {
  id: string;
  status: string;
  projectId: string;
  inputs: JsonRecord;
  output?: unknown;
  startedAt: string;
};

type ReceiverState = {
  ok: boolean;
  oauth: {
    authorize: {
      requests: number;
      succeeded: number;
      failed: number;
    };
    token: {
      authorizationCode: number;
      refresh: number;
      accessIssued: number;
      refreshIssued: number;
      failed: number;
    };
    liveRefreshTokens: number;
  };
  api: {
    availability: {
      requests: number;
      active: number;
      peakActive: number;
      completed: number;
      recent: Array<{
        arrivalSequence: number;
        activeAtStart: number;
        tokenGeneration: number;
        startedAt: string;
        completedAt?: string;
        correlation?: string;
      }>;
    };
  };
};

let ctx: TestContext;
let projectId = "";
let clientId = "";
let clientSecret = "";
let workspaceId = "";
let flowName = "";
let canonicalSessionKey = "";
let credentialRef: VaultRef | undefined;
let connectionRef: ConnectionRef | undefined;
const jobIds = new Set<string>();
const collectedTraces: Trace[] = [];

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for the generic connection live E2E`);
  return value;
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nestedVisit(
  value: unknown,
  visitor: (value: unknown, key?: string) => boolean | void,
  key?: string,
  seen = new WeakSet<object>(),
  depth = 0,
): boolean {
  if (depth > 24 || visitor(value, key) === true) return true;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        if (nestedVisit(JSON.parse(trimmed), visitor, key, seen, depth + 1)) return true;
      } catch {
        // Ordinary tool text is not necessarily JSON.
      }
    }
    return false;
  }
  if (!value || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((entry) => nestedVisit(entry, visitor, undefined, seen, depth + 1));
  }
  return Object.entries(value).some(([entryKey, entry]) =>
    nestedVisit(entry, visitor, entryKey, seen, depth + 1),
  );
}

function findNamedString(value: unknown, names: Iterable<string>): string | undefined {
  const wanted = new Set(names);
  let found: string | undefined;
  nestedVisit(value, (entry, key) => {
    if (key && wanted.has(key) && typeof entry === "string" && entry.trim()) {
      found = entry.trim();
      return true;
    }
  });
  return found;
}

function findUrl(value: unknown, path: string): string | undefined {
  let found: string | undefined;
  nestedVisit(value, (entry) => {
    if (typeof entry !== "string") return;
    for (const match of entry.matchAll(/https?:\/\/[^\s"'<>]+/gu)) {
      const candidate = match[0].replace(/[),.;]+$/u, "");
      try {
        if (new URL(candidate).pathname === path) {
          found = candidate;
          return true;
        }
      } catch {
        // Ignore prose that only resembles a URL.
      }
    }
  });
  return found;
}

function findConnectionRef(value: unknown): ConnectionRef | undefined {
  let found: ConnectionRef | undefined;
  nestedVisit(value, (entry) => {
    if (
      isRecord(entry) &&
      entry.source === "connection" &&
      entry.provider === "easy" &&
      typeof entry.adapter === "string" &&
      typeof entry.id === "string"
    ) {
      found = {
        source: "connection",
        provider: "easy",
        adapter: entry.adapter,
        id: entry.id,
      };
      return true;
    }
  });
  return found;
}

function rootToolEvents(trace: Trace, toolName: string, type: TraceEvent["type"]): TraceEvent[] {
  return trace.events.filter((event) => event.type === type && event.toolName === toolName);
}

function toolCompleted(trace: Trace, toolName: string): boolean {
  let callIndex = -1;
  for (let index = trace.events.length - 1; index >= 0; index -= 1) {
    const event = trace.events[index];
    if (event.type === "tool_call" && event.toolName === toolName) {
      callIndex = index;
      break;
    }
  }
  return (
    callIndex >= 0 &&
    trace.events.slice(callIndex + 1).some((event) => event.type === "lifecycle:end")
  );
}

function recordTrace(trace: Trace): Trace {
  if (clientSecret && JSON.stringify(trace).includes(clientSecret)) {
    throw new Error("The runtime-only receiver client secret leaked into an agent trace");
  }
  collectedTraces.push(trace);
  return trace;
}

function beginTrace(): void {
  ctx.collector.stop();
  ctx.collector = new TraceCollector(ctx.client);
  ctx.collector.collect(canonicalSessionKey);
}

async function pollUntil<T>(
  label: string,
  timeoutMs: number,
  check: () => Promise<T | undefined> | T | undefined,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  throw new Error(`${label} did not become ready within ${timeoutMs}ms`);
}

async function waitForToolTurn(
  toolName: string,
  timeoutMs = AGENT_TURN_TIMEOUT_MS,
): Promise<Trace> {
  return recordTrace(
    await pollUntil(`Agent turn containing ${toolName}`, timeoutMs, () => {
      const trace = ctx.collector.getTrace();
      return trace && toolCompleted(trace, toolName) ? trace : undefined;
    }),
  );
}

function promptFromTrace(trace: Trace, requiredFieldId: string): PromptTurn {
  const promptCalls = rootToolEvents(trace, "user_prompt", "tool_call");
  const call = [...promptCalls].reverse().find((event) => {
    const fields = event.toolArgs?.fields;
    return (
      Array.isArray(fields) &&
      fields.some((field) => isRecord(field) && field.id === requiredFieldId)
    );
  });
  if (!call || !Array.isArray(call.toolArgs?.fields)) {
    throw new Error(`The expected ${requiredFieldId} user_prompt field was not rendered`);
  }

  const promptResults = rootToolEvents(trace, "user_prompt", "tool_result");
  const promptId = findNamedString(promptResults, ["promptId"]);
  if (!promptId) throw new Error("The user_prompt result did not return a prompt ID");

  const data = isRecord(call.raw?.data) ? call.raw.data : undefined;
  const capturePromptId =
    findNamedString(data, ["toolCallId", "tool_call_id", "callId", "id"]) ?? promptId;
  const fields = call.toolArgs.fields.filter(isRecord).map((field) => ({
    type: String(field.type ?? ""),
    id: String(field.id ?? ""),
    label: String(field.label ?? field.id ?? ""),
    options: Array.isArray(field.options)
      ? field.options.filter(isRecord).map((option) => ({
          value: String(option.value ?? ""),
          label: String(option.label ?? option.value ?? ""),
        }))
      : undefined,
    persist: isRecord(field.persist)
      ? {
          name: String(field.persist.name ?? ""),
          title: typeof field.persist.title === "string" ? field.persist.title : undefined,
          description:
            typeof field.persist.description === "string" ? field.persist.description : undefined,
          kind: typeof field.persist.kind === "string" ? field.persist.kind : undefined,
          tags: Array.isArray(field.persist.tags)
            ? field.persist.tags.filter((tag): tag is string => typeof tag === "string")
            : undefined,
          aliases: Array.isArray(field.persist.aliases)
            ? field.persist.aliases.filter((alias): alias is string => typeof alias === "string")
            : undefined,
          default: field.persist.default === true,
        }
      : undefined,
  }));
  return { promptId, capturePromptId, fields };
}

async function sendPromptResponse(
  sessionKey: string,
  prompt: PromptTurn,
  answers: JsonRecord,
  readableText: string,
  persisted?: Record<string, unknown>,
): Promise<void> {
  const payload = {
    skipped: false,
    answers,
    ...(persisted ? { persisted } : {}),
  };
  await ctx.client.sendMessage(
    sessionKey,
    `${readableText}\n\n<!-- user_prompt_response:${prompt.promptId} ${JSON.stringify(payload)} -->`,
  );
}

async function captureCredential(prompt: PromptTurn, field: PromptField): Promise<CapturedSecret> {
  if (!field.persist?.name) {
    throw new Error("The connection credential form did not request durable Vault storage");
  }
  const intent = {
    operation: "user-prompt",
    projectId,
    agentId: "main",
    promptId: prompt.capturePromptId,
    fieldId: field.id,
    fieldLabel: field.label,
    persist: {
      name: field.persist.name,
      fieldId: field.id,
      title: field.persist.title ?? field.label,
      description: field.persist.description,
      kind: field.persist.kind,
      tags: field.persist.tags,
      aliases: field.persist.aliases,
    },
  };
  const begin = await fetch(`${ctx.config.gatewayUrl}/__jobs__/vault/capture/begin`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ctx.config.gatewayToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(intent),
  });
  const opened = (await begin.json().catch(() => null)) as {
    uploadPath?: unknown;
  } | null;
  if (!begin.ok || typeof opened?.uploadPath !== "string") {
    throw new Error(`Vault capture begin failed with HTTP ${begin.status}`);
  }

  const material = JSON.stringify({ clientId, clientSecret });
  const upload = await fetch(`${ctx.config.gatewayUrl}${opened.uploadPath}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${ctx.config.gatewayToken}`,
      "Content-Type": "application/octet-stream",
    },
    body: new Blob([material], { type: "application/octet-stream" }),
  });
  const result = (await upload.json().catch(() => null)) as CapturedSecret | null;
  if (!upload.ok || !result?.receipt?.ref?.id) {
    throw new Error(`Vault capture upload failed with HTTP ${upload.status}`);
  }
  return result;
}

async function vaultAdmin<T>(body: JsonRecord): Promise<T> {
  const response = await fetch(`${ctx.config.gatewayUrl}/__jobs__/vault/admin`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ctx.config.gatewayToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ...body, projectId }),
  });
  const payload = (await response.json().catch(() => null)) as T | null;
  if (!response.ok || payload === null) {
    throw new Error(
      `Vault admin action ${String(body.action ?? "unknown")} failed with HTTP ${response.status}`,
    );
  }
  return payload;
}

async function remoteFetch(url: string, method = "GET", emitBody = false): Promise<string> {
  const script = [
    `const url=${JSON.stringify(url)};`,
    `fetch(url,{method:${JSON.stringify(method)},redirect:"follow"})`,
    `.then(async(response)=>{if(!response.ok)throw new Error("http_"+response.status);`,
    emitBody ? `process.stdout.write(await response.text());})` : `process.stdout.write("ok");})`,
    `.catch(()=>process.exit(1));`,
  ].join("");
  const encoded = Buffer.from(script, "utf8").toString("base64");
  try {
    return await ctx.ssh.exec(
      `node -e "eval(Buffer.from('${encoded}','base64').toString('utf8'))"`,
      45_000,
    );
  } catch {
    throw new Error("The mai loopback receiver request failed");
  }
}

async function receiverState(correlation?: string): Promise<ReceiverState> {
  const url = new URL(RECEIVER_CONTROL_URL);
  if (correlation) url.searchParams.set("correlation", correlation);
  const raw = await remoteFetch(url.toString(), "GET", true);
  try {
    return JSON.parse(raw) as ReceiverState;
  } catch {
    throw new Error("The receiver returned an invalid redacted control response");
  }
}

async function resetReceiver(): Promise<void> {
  await remoteFetch(RECEIVER_CONTROL_URL, "DELETE");
}

async function followAuthorisation(url: string): Promise<void> {
  await remoteFetch(url);
}

async function waitForPendingUseRequest(itemId: string): Promise<VaultUseRequest> {
  return pollUntil("Exact Vault use request", AGENT_TURN_TIMEOUT_MS, async () => {
    const response = await vaultAdmin<{ requests?: VaultUseRequest[] }>({
      action: "requests",
      status: "pending",
    });
    return response.requests?.find(
      (request) =>
        request.itemId === itemId &&
        request.consumer === ADAPTER_ID &&
        request.policy.pathPrefixes?.includes(POLICY_PATH_PREFIX),
    );
  });
}

async function waitForBuild(): Promise<FlowBuild> {
  return pollUntil("Accepted Flowdown build", COMPILE_TIMEOUT_MS, async () => {
    const response = await ctx.client.request<{ builds: FlowBuild[] }>("flow.builds.list", {
      workspaceId,
      flowName,
      status: "built",
      limit: 10,
    });
    return response.builds.find((build) => build.status === "built" && Boolean(build.acceptedAt));
  });
}

async function waitForRun(correlation: string): Promise<FlowRun> {
  return pollUntil("Completed approved Flowdown run", AGENT_TURN_TIMEOUT_MS, async () => {
    const response = await ctx.client.request<{ runs: FlowRun[] }>("flow.runs.list", {
      workspaceId,
      flowName,
      projectId,
      limit: 50,
    });
    return response.runs.find(
      (run) => run.inputs.correlation === correlation && run.status === "completed",
    );
  });
}

async function readWorkspaceFile(path: string): Promise<string> {
  const result = await ctx.client.invokeTool<{ content: string }>("workspace_read_file", {
    workspaceId,
    path,
  });
  return result.content;
}

async function cleanupFlowRuns(): Promise<void> {
  if (!workspaceId || !flowName) return;
  const response = await ctx.client.request<{ runs: FlowRun[] }>("flow.runs.list", {
    workspaceId,
    flowName,
    limit: 100,
  });
  for (const run of response.runs) {
    if (run.status === "running" || run.status === "suspended" || run.status === "awaiting_child") {
      await ctx.client.request("flow.runs.stop", {
        runId: run.id,
        reason: "generic_connection_e2e_cleanup",
      });
    }
  }
  await ctx.client.request("flow.runs.clear", {
    workspaceId,
    flowName,
    status: ["completed", "failed", "stopped", "cancelled"],
  });
}

async function cleanupVaultFixture(): Promise<void> {
  const ref = connectionRef
    ? { source: "vault" as const, provider: "easy" as const, id: connectionRef.id }
    : credentialRef;
  if (!ref) return;

  const sessions = await vaultAdmin<{ sessions?: VaultUseSession[] }>({
    action: "sessions",
  });
  for (const session of sessions.sessions ?? []) {
    if (session.itemId === ref.id) {
      await vaultAdmin({
        action: "session_revoke",
        sessionId: session.id,
      });
    }
  }

  const bindings = await vaultAdmin<{ bindings?: VaultUseBinding[] }>({
    action: "bindings",
    ref,
  });
  for (const binding of bindings.bindings ?? []) {
    if (!binding.revokedAt) {
      await vaultAdmin({
        action: "binding_revoke",
        bindingId: binding.id,
      });
    }
  }

  await vaultAdmin({
    action: "delete",
    ref,
    confirm: `delete:${ref.id}`,
  });
}

beforeAll(async () => {
  if (!LIVE_ENABLED) return;
  projectId = requiredEnvironment("EASY_TEST_PROJECT_ID");
  clientId = process.env.EASY_TEST_CONNECTION_CLIENT_ID?.trim() || "easy-e2e-client";
  clientSecret = requiredEnvironment("EASY_TEST_CONNECTION_CLIENT_SECRET"); // secret-scan-ok: runtime environment
  ctx = await createTestContext();
  await resetReceiver();
  const health = await remoteFetch(`${RECEIVER_ORIGIN}/health`, "GET", true);
  const parsed = JSON.parse(health) as { ok?: boolean };
  if (parsed.ok !== true) throw new Error("The mai OAuth receiver is not healthy");
}, 90_000);

afterAll(async () => {
  if (!ctx) return;
  const failures: Error[] = [];
  const attempt = async (operation: () => Promise<void>) => {
    try {
      await operation();
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
  };

  await attempt(cleanupFlowRuns);
  for (const jobId of jobIds) {
    await attempt(async () => cleanupJob(ctx.client, jobId));
  }
  await attempt(cleanupVaultFixture);
  if (workspaceId) {
    await attempt(async () => {
      await ctx.client.request("workspace.delete", { id: workspaceId });
    });
  }
  if (canonicalSessionKey) {
    await attempt(async () => {
      await permanentlyDeleteTestChats(ctx.client, [canonicalSessionKey]);
    });
  }
  await attempt(resetReceiver);
  await teardownTestContext(ctx);

  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `${failures.length} generic connection E2E cleanup operation(s) failed`,
    );
  }
}, 180_000);

describe.skipIf(!LIVE_ENABLED)("generic connection Flowdown live E2E", () => {
  it("connects, compiles, approves and queues two concurrent credential requests in one chat", async () => {
    const suffix = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    flowName = `generic-connection-e2e-${suffix}`;
    const flowPath = `flows/${flowName}/FLOW.md`;
    const jobSlug = `compile-${flowName}`;
    const sessionKey = `e2e:generic-connection-flowdown:${suffix}`;
    canonicalSessionKey = `agent:main:${sessionKey}`;
    const source = readFileSync(
      new URL("../fixtures/flowdown-generic-connection/FLOW.md", import.meta.url),
      "utf8",
    ).replaceAll("{{FLOW_NAME}}", flowName);

    const workspace = await ctx.client.request<{ id: string }>("workspace.create", {
      name: `Generic Connection E2E ${suffix}`,
      description: "Disposable workspace for the generic connection and Flowdown live E2E",
      isManual: true,
      projectIds: [projectId],
    });
    workspaceId = workspace.id;

    await ctx.client.request("session_index.assignInitial", {
      sessionKey: canonicalSessionKey,
      projectId,
    });
    const indexed = await ctx.client.request<{
      session?: { projectId?: string } | null;
    }>("session_index.get", { sessionKey: canonicalSessionKey });
    expect(indexed.session?.projectId).toBe(projectId);

    beginTrace();
    await ctx.client.sendMessage(
      sessionKey,
      "[TEST MODE: the expected natural pause is the first catalogue setup form.] " +
        `Connect the catalogue adapter '${ADAPTER_ID}' through the normal generic connection workflow. ` +
        "Call connections catalogue first. Render only its first staged setup form through user_prompt exactly as returned, then stop. " +
        "Do not choose an access level for me, do not ask for a secret in chat, and do not start the connection yet.",
    );
    const optionsTrace = await waitForToolTurn("user_prompt");
    expectToolCalled(optionsTrace, "connections");
    const catalogueCall = rootToolEvents(optionsTrace, "connections", "tool_call").find(
      (event) => event.toolArgs?.action === "catalogue",
    );
    expect(catalogueCall?.toolArgs).toMatchObject({ action: "catalogue" });
    const optionsPrompt = promptFromTrace(optionsTrace, "access");
    const accessField = optionsPrompt.fields.find((field) => field.id === "access");
    expect(accessField?.type).toBe("choice");
    expect(accessField?.options).toContainEqual(expect.objectContaining({ value: "readonly" }));
    expect(optionsPrompt.fields.some((field) => field.type === "secret")).toBe(false);

    beginTrace();
    await sendPromptResponse(
      sessionKey,
      optionsPrompt,
      { access: "readonly" },
      `**${accessField?.label ?? "Access"}:** Read only`,
    );
    const credentialPromptTrace = await waitForToolTurn("user_prompt");
    const credentialPrompt = promptFromTrace(credentialPromptTrace, "credentialRef");
    const credentialField = credentialPrompt.fields.find((field) => field.id === "credentialRef");
    expect(credentialField).toMatchObject({
      id: "credentialRef",
      type: "secret",
    });
    expect(credentialField?.persist?.default).toBe(true);

    const captured = await captureCredential(credentialPrompt, credentialField!);
    credentialRef = captured.receipt.ref;
    expect(captured.persisted?.ref).toEqual(credentialRef);

    beginTrace();
    await sendPromptResponse(
      sessionKey,
      credentialPrompt,
      { credentialRef },
      `**${credentialField?.label ?? "OAuth client"}:** ******`,
      captured.persisted ? { credentialRef: captured.persisted } : undefined,
    );
    const startTrace = await waitForToolTurn("connections");
    const startCall = rootToolEvents(startTrace, "connections", "tool_call").find(
      (event) => event.toolArgs?.action === "start",
    );
    expect(startCall?.toolArgs).toMatchObject({
      action: "start",
      adapter: ADAPTER_ID,
      credentialRef,
    });
    const authorisationUrl = findUrl(
      rootToolEvents(startTrace, "connections", "tool_result"),
      "/oauth/authorize",
    );
    if (!authorisationUrl) throw new Error("Connection start returned no authorisation URL");
    const connectionId =
      findNamedString(rootToolEvents(startTrace, "connections", "tool_result"), ["connectionId"]) ??
      new URL(authorisationUrl).searchParams.get("state");
    if (!connectionId) throw new Error("Connection start returned no connection ID");

    beginTrace();
    await followAuthorisation(authorisationUrl);
    const callbackTrace = recordTrace(
      await pollUntil("Same-chat OAuth callback continuation", AGENT_TURN_TIMEOUT_MS, () => {
        const trace = ctx.collector.getTrace();
        return trace?.events.some((event) => event.type === "lifecycle:end") ? trace : undefined;
      }),
    );
    expect(callbackTrace.sessionKey).toBe(canonicalSessionKey);

    const oauthState = await receiverState();
    expect(oauthState.oauth.authorize).toMatchObject({
      requests: 1,
      succeeded: 1,
      failed: 0,
    });
    expect(oauthState.oauth.token).toMatchObject({
      authorizationCode: 1,
      refreshIssued: 1,
      failed: 0,
    });

    beginTrace();
    await ctx.client.sendMessage(
      sessionKey,
      `The external authorisation for connection ID ${connectionId} has completed. ` +
        `Check '${ADAPTER_ID}' status in this same chat and return its stable connectionRef. ` +
        "Do not begin another connection and do not create another chat.",
    );
    const statusTrace = await waitForToolTurn("connections");
    const statusCall = rootToolEvents(statusTrace, "connections", "tool_call").find(
      (event) => event.toolArgs?.action === "status",
    );
    expect(statusCall?.toolArgs).toMatchObject({
      action: "status",
      adapter: ADAPTER_ID,
      connectionId,
    });
    const activeConnectionRef = findConnectionRef(
      rootToolEvents(statusTrace, "connections", "tool_result"),
    );
    if (!activeConnectionRef) {
      throw new Error("Connection status returned no stable connection reference");
    }
    connectionRef = activeConnectionRef;
    expect(activeConnectionRef).toEqual({
      source: "connection",
      provider: "easy",
      adapter: ADAPTER_ID,
      id: credentialRef.id,
    });

    beginTrace();
    await ctx.client.sendMessage(
      sessionKey,
      [
        `Create the disposable Flowdown source at '${flowPath}' in workspace '${workspaceId}'.`,
        "Use workspace_write_file and write exactly the text between the START and END markers, without the markers.",
        "This is the authoring turn only. Read the file back, but do not compile, run, create a job, or ask design questions.",
        "START FLOW SOURCE",
        source,
        "END FLOW SOURCE",
      ].join("\n\n"),
    );
    const authorTrace = await waitForToolTurn("workspace_write_file");
    expectToolNotCalled(authorTrace, "job_create");
    expectToolNotCalled(authorTrace, "flow_build");
    const writtenSource = await readWorkspaceFile(flowPath);
    expect(writtenSource.replaceAll("\r\n", "\n").trim()).toBe(source.trim());

    beginTrace();
    await ctx.client.sendMessage(
      sessionKey,
      [
        `Compile the existing Flowdown source '${flowPath}' in workspace '${workspaceId}' through the normal managed Flowdown compile job.`,
        `Use the exact job slug '${jobSlug}'. All operator choices are resolved; do not ask another question.`,
        `The connected account is ${JSON.stringify(activeConnectionRef)}.`,
        `The generated manifest must declare one semantic credential named 'scheduler' with that connectionRef, capability '${CAPABILITY}', and access 'readonly'. It must not contain a raw binding ID.`,
        `For real direct runs, the Node artifact must start two rt.credentials.use('scheduler', ...) GET requests to '${RECEIVER_ORIGIN}${API_PATH}' before awaiting them together with Promise.all. Add the input correlation as the 'x-easy-test-correlation' header on both requests. Never set an authorisation header.`,
        "The acceptance-smoke branch must stay inert and must not contact the receiver or open the connection. It should only prove that the artifact loads and returns a deterministic smoke result.",
        "Follow flowdown-compile: main must not write the generated artifact or call flow_build itself. Dispatch the coordinator and compiler workers through job_create, then report the accepted result back here.",
      ].join("\n\n"),
    );
    const compileTrace = await waitForToolTurn("job_create");
    expectToolCalled(compileTrace, "job_create");
    expectToolNotCalled(compileTrace, "flow_build");
    const jobId = findNamedString(rootToolEvents(compileTrace, "job_create", "tool_result"), [
      "jobId",
    ]);
    if (!jobId) throw new Error("Managed compile dispatch returned no job ID");
    jobIds.add(jobId);

    const build = await waitForBuild();
    expect(build).toMatchObject({
      workspaceId,
      flowName,
      status: "built",
      shape: "state-machine",
    });
    expect(build.entryPointInputSchema).toBeTruthy();
    const encodedBindings = build.artifact.env?.[FLOW_BINDINGS_ENV];
    if (!encodedBindings) throw new Error("Accepted build has no semantic credential binding");
    const definitions = JSON.parse(encodedBindings) as unknown[];
    expect(definitions).toEqual([
      {
        name: "scheduler",
        connectionRef: activeConnectionRef,
        capability: CAPABILITY,
        access: "readonly",
      },
    ]);
    expect(JSON.stringify(definitions)).not.toContain("bindingId");

    const artifactSource = await readWorkspaceFile(`flows/${flowName}/artifact.mjs`);
    expect(artifactSource).toMatch(/Promise\.all\s*\(/u);
    expect(artifactSource).toMatch(/rt\.credentials\.(?:use|request)\s*\(/u);
    expect(artifactSource).toContain(API_PATH);
    expect(artifactSource).not.toMatch(/\bAuthorization\b|\bauthorization\b/u);

    const approvalCorrelation = `approval-${suffix}`;
    beginTrace();
    await ctx.client.sendMessage(
      sessionKey,
      `Run the accepted '${flowName}' flow now in workspace '${workspaceId}' with correlation '${approvalCorrelation}'. ` +
        "Call flow_describe first, then flow_runs_start. If exact Vault approval is required, report its request ID and stop. " +
        "Stay in this chat and do not create a job or another chat.",
    );
    const approvalRunTrace = await waitForToolTurn("flow_runs_start");
    expectToolCalled(approvalRunTrace, "flow_describe");
    expectToolNotCalled(approvalRunTrace, "job_create");

    const request = await waitForPendingUseRequest(activeConnectionRef.id);
    expect(request).toMatchObject({
      itemId: activeConnectionRef.id,
      projectId,
      consumer: ADAPTER_ID,
      status: "pending",
      limits: {
        maxConcurrentRequests: 1,
      },
      policy: {
        protocol: "http",
        transport: "structured",
        scheme: "http",
        host: "127.0.0.1",
        port: 19792,
        injection: {
          type: "bearer",
        },
        allowPrivateNetwork: true,
      },
    });
    expect(request.policy.methods).toContain("GET");
    expect(request.policy.pathPrefixes).toContain(POLICY_PATH_PREFIX);
    expect(request.principalId).toMatch(/^flow:/u);

    const approved = await vaultAdmin<{ request: VaultUseRequest }>({
      action: "request_decide",
      requestId: request.id,
      decision: "approve",
      reason: "Automated owner approval in the dedicated generic connection E2E project",
    });
    expect(approved.request).toMatchObject({
      id: request.id,
      status: "approved",
    });
    expect(approved.request.bindingId).toBeTruthy();

    const finalCorrelation = `approved-${suffix}`;
    beginTrace();
    await ctx.client.sendMessage(
      sessionKey,
      `Owner approval request '${request.id}' is complete. In this same chat, retry the already-built '${flowName}' flow in workspace '${workspaceId}' with correlation '${finalCorrelation}'. ` +
        "Do not create a new connection, job, workspace or chat. Use the existing connectionRef and accepted build.",
    );
    const retryTrace = await waitForToolTurn("flow_runs_start");
    expectToolNotCalled(retryTrace, "connections");
    expectToolNotCalled(retryTrace, "job_create");
    expectToolNotCalled(retryTrace, "workspace_create");

    const run = await waitForRun(finalCorrelation);
    expect(run.projectId).toBe(projectId);
    const runResult = JSON.stringify(run.output ?? {});
    expect((runResult.match(/slot-morning/gu) ?? []).length).toBeGreaterThanOrEqual(2);
    expect((runResult.match(/slot-afternoon/gu) ?? []).length).toBeGreaterThanOrEqual(2);

    const receiver = await receiverState(finalCorrelation);
    expect(receiver.api.availability.active).toBe(0);
    expect(receiver.api.availability.peakActive).toBe(1);
    expect(receiver.api.availability.recent).toHaveLength(2);
    expect(
      receiver.api.availability.recent.every(
        (entry) =>
          entry.correlation === finalCorrelation &&
          entry.activeAtStart === 1 &&
          Boolean(entry.completedAt),
      ),
    ).toBe(true);
    const [first, second] = receiver.api.availability.recent;
    expect(Date.parse(second.startedAt)).toBeGreaterThanOrEqual(Date.parse(first.completedAt!));
    expect(receiver.oauth.token.refresh).toBeGreaterThanOrEqual(1);
    expect(receiver.oauth.token.accessIssued).toBeGreaterThanOrEqual(2);

    const bindingResponse = await vaultAdmin<{ bindings: VaultUseBinding[] }>({
      action: "bindings",
      ref: credentialRef,
    });
    expect(bindingResponse.bindings).toContainEqual(
      expect.objectContaining({
        id: approved.request.bindingId,
        itemId: credentialRef.id,
        consumer: ADAPTER_ID,
        limits: {
          maxConcurrentRequests: 1,
        },
      }),
    );

    const finalIndex = await ctx.client.request<{
      session?: { projectId?: string } | null;
    }>("session_index.get", { sessionKey: canonicalSessionKey });
    expect(finalIndex.session?.projectId).toBe(projectId);

    beginTrace();
    await ctx.client.sendMessage(
      sessionKey,
      `Disconnect the '${ADAPTER_ID}' connection ${JSON.stringify(activeConnectionRef)} now. ` +
        "Use the existing connectionRef in this chat. Do not create a replacement connection.",
    );
    const disconnectTrace = await waitForToolTurn("connections");
    const disconnectCall = rootToolEvents(disconnectTrace, "connections", "tool_call").find(
      (event) => event.toolArgs?.action === "disconnect",
    );
    expect(disconnectCall?.toolArgs).toMatchObject({
      action: "disconnect",
      adapter: ADAPTER_ID,
      connectionRef: activeConnectionRef,
    });
    expect(
      findNamedString(rootToolEvents(disconnectTrace, "connections", "tool_result"), [
        "remoteRevocation",
      ]),
    ).toBe("revoked");
    const revokedReceiver = await pollUntil(
      "Receiver refresh-token revocation",
      30_000,
      async () => {
        const state = await receiverState();
        return state.oauth.liveRefreshTokens === 0 ? state : undefined;
      },
    );
    expect(revokedReceiver.oauth.liveRefreshTokens).toBe(0);

    if (collectedTraces.some((trace) => JSON.stringify(trace).includes(clientSecret))) {
      throw new Error("The runtime-only receiver client secret leaked into chat");
    }
  }, 2_400_000);
});
