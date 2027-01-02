import fs from "node:fs/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import { HOOK_TOKEN_HEADER } from "../canon/wire-headers.js";
import { resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import { drainSystemEvents, peekSystemEvents } from "../infra/system-events.js";
import { createEndpoint, revokeEndpoint, setEndpointEnabled } from "../infra/webhook-endpoints.js";
import { setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { DEDUPE_TTL_MS } from "./server-constants.js";
import {
  cronIsolatedRun,
  installGatewayTestHooks,
  testState,
  withGatewayServer,
  waitForSystemEvent,
} from "./test-helpers.js";

// A run's report into its session goes through the durable session-input queue; here it is recorded, not run.
const sessionNotices = vi.hoisted(() => ({ delivered: [] as unknown[] }));
vi.mock("../agents/session-input/system-delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/session-input/system-delivery.js")>()),
  deliverSystemSessionInput: async (params: unknown) => {
    sessionNotices.delivered.push(params);
    return { status: "queued" };
  },
}));

installGatewayTestHooks({ scope: "suite" });

const resolveMainKey = () => resolveMainSessionKeyFromConfig();
const HOOK_TOKEN = "hook-secret";

afterEach(() => {
  vi.restoreAllMocks();
});

function buildHookJsonHeaders(options?: {
  token?: string | null;
  headers?: Record<string, string>;
}): Record<string, string> {
  const token = options?.token === undefined ? HOOK_TOKEN : options.token;
  return {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...options?.headers,
  };
}

async function postHook(
  port: number,
  path: string,
  body: Record<string, unknown> | string,
  options?: {
    token?: string | null;
    headers?: Record<string, string>;
  },
): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: buildHookJsonHeaders(options),
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function setMainAndHooksAgents(): void {
  testState.agentsConfig = {
    list: [{ id: "main", default: true }, { id: "hooks" }],
  };
}

function mockIsolatedRunOkOnce(): void {
  cronIsolatedRun.mockClear();
  cronIsolatedRun.mockResolvedValueOnce({
    status: "ok",
    summary: "done",
  });
}

function mockIsolatedRunOk(): void {
  cronIsolatedRun.mockClear();
  cronIsolatedRun.mockResolvedValue({
    status: "ok",
    summary: "done",
  });
}

async function postAgentHookWithIdempotency(port: number, idempotencyKey: string, headers?: Record<string, string>) {
  const response = await postHook(
    port,
    "/hooks/agent",
    { message: "Do it", name: "Email" },
    { headers: { "Idempotency-Key": idempotencyKey, ...headers } },
  );
  expect(response.status).toBe(200);
  return response;
}

async function expectFirstHookDelivery(port: number, idempotencyKey: string, headers?: Record<string, string>) {
  const first = await postAgentHookWithIdempotency(port, idempotencyKey, headers);
  const firstBody = (await first.json()) as { runId?: string };
  expect(firstBody.runId).toBeTruthy();
  await waitForSystemEvent();
  drainSystemEvents(resolveMainKey());
  return firstBody;
}

describe("gateway server hooks", () => {
  test("handles auth, wake, and agent flows", async () => {
    testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
    setMainAndHooksAgents();
    await withGatewayServer(async ({ port }) => {
      const resNoAuth = await postHook(port, "/hooks/wake", { text: "Ping" }, { token: null });
      expect(resNoAuth.status).toBe(401);

      const resWake = await postHook(port, "/hooks/wake", { text: "Ping", mode: "next-sentry" });
      expect(resWake.status).toBe(200);
      const wakeEvents = await waitForSystemEvent();
      expect(wakeEvents.some((e) => e.includes("Ping"))).toBe(true);
      drainSystemEvents(resolveMainKey());

      mockIsolatedRunOkOnce();
      const resAgent = await postHook(port, "/hooks/agent", { message: "Do it", name: "Email" });
      expect(resAgent.status).toBe(200);
      const agentEvents = await waitForSystemEvent();
      expect(agentEvents.some((e) => e.includes("Hook Email: done"))).toBe(true);
      const firstCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as {
        deliveryContract?: string;
        messageOrigin?: string;
        inputProvenance?: {
          kind?: string;
          sourceChannel?: string;
          sourceTool?: string;
          origin?: string;
        };
        job?: { payload?: { externalContentSource?: string } };
      };
      expect(firstCall?.deliveryContract).toBe("shared");
      expect(firstCall?.messageOrigin).toBe("hook");
      expect(firstCall?.inputProvenance).toEqual({
        kind: "internal_system",
        sourceChannel: "hook",
        sourceTool: "gateway.hooks.agent",
        origin: "hook",
      });
      expect(firstCall?.job?.payload?.externalContentSource).toBe("webhook");
      drainSystemEvents(resolveMainKey());

      mockIsolatedRunOkOnce();
      const resAgentModel = await postHook(port, "/hooks/agent", {
        message: "Do it",
        name: "Email",
        model: "openai/gpt-4.1-mini",
      });
      expect(resAgentModel.status).toBe(200);
      await waitForSystemEvent();
      const call = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as {
        job?: { payload?: { model?: string } };
      };
      expect(call?.job?.payload?.model).toBe("openai/gpt-4.1-mini");
      drainSystemEvents(resolveMainKey());

      mockIsolatedRunOkOnce();
      const resAgentWithId = await postHook(port, "/hooks/agent", {
        message: "Do it",
        name: "Email",
        agentId: "hooks",
      });
      expect(resAgentWithId.status).toBe(200);
      await waitForSystemEvent();
      const routedCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as {
        job?: { agentId?: string };
      };
      expect(routedCall?.job?.agentId).toBe("hooks");
      drainSystemEvents(resolveMainKey());

      mockIsolatedRunOkOnce();
      const resAgentUnknown = await postHook(port, "/hooks/agent", {
        message: "Do it",
        name: "Email",
        agentId: "missing-agent",
      });
      expect(resAgentUnknown.status).toBe(200);
      await waitForSystemEvent();
      const fallbackCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as {
        job?: { agentId?: string };
      };
      expect(fallbackCall?.job?.agentId).toBe("main");
      drainSystemEvents(resolveMainKey());

      const resQuery = await postHook(port, "/hooks/wake?token=hook-secret", { text: "Query auth" }, { token: null });
      expect(resQuery.status).toBe(400);
      // The refusal is where a caller learns the header name (#703).
      const queryRefusal = await resQuery.text();
      expect(queryRefusal).toContain(HOOK_TOKEN_HEADER);

      const resBadChannel = await postHook(port, "/hooks/agent", {
        message: "Nope",
        channel: "sms",
      });
      expect(resBadChannel.status).toBe(400);
      expect(peekSystemEvents(resolveMainKey()).length).toBe(0);

      const resHeader = await postHook(
        port,
        "/hooks/wake",
        { text: "Header auth" },
        { token: null, headers: { "x-player-one-token": HOOK_TOKEN } },
      );
      expect(resHeader.status).toBe(200);
      const headerEvents = await waitForSystemEvent();
      expect(headerEvents.some((e) => e.includes("Header auth"))).toBe(true);
      drainSystemEvents(resolveMainKey());

      const resGet = await fetch(`http://127.0.0.1:${port}/hooks/wake`, {
        method: "GET",
        headers: { Authorization: "Bearer hook-secret" },
      });
      expect(resGet.status).toBe(405);

      const resBlankText = await postHook(port, "/hooks/wake", { text: " " });
      expect(resBlankText.status).toBe(400);

      const resBlankMessage = await postHook(port, "/hooks/agent", { message: " " });
      expect(resBlankMessage.status).toBe(400);

      const resBadJson = await postHook(port, "/hooks/wake", "{");
      expect(resBadJson.status).toBe(400);
    });
  });

  test("preserves mapped hook provenance across async dispatch", async () => {
    testState.hooksConfig = {
      enabled: true,
      token: HOOK_TOKEN,
      mappings: [
        {
          match: { path: "gmail" },
          action: "agent",
          messageTemplate: "New email from {{messages[0].from}}",
          sessionKey: "main",
        },
      ],
    };
    setMainAndHooksAgents();

    await withGatewayServer(async ({ port }) => {
      mockIsolatedRunOkOnce();
      const response = await postHook(port, "/hooks/gmail", {
        source: "gmail",
        messages: [{ id: "msg-1", from: "Ada", subject: "Hello", snippet: "Hi", body: "Body" }],
      });
      expect(response.status).toBe(200);
      await waitForSystemEvent();

      const call = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as {
        sessionKey?: string;
        job?: { payload?: { externalContentSource?: string } };
      };
      expect(call?.sessionKey).toBe("main");
      expect(call?.job?.payload?.externalContentSource).toBe("gmail");
      drainSystemEvents(resolveMainKey());
    });
  });

  test("marks mail that came in at the Gmail hook's own address, whatever another hook's request calls itself", async () => {
    const mapping = (path: string) => ({
      match: { path },
      action: "agent" as const,
      messageTemplate: "New email from {{messages[0].from}}",
    });
    testState.hooksConfig = {
      enabled: true,
      token: HOOK_TOKEN,
      mappings: [mapping("gmail"), mapping("gmail/copy"), mapping("shop")],
    };
    setMainAndHooksAgents();

    await withGatewayServer(async ({ port }) => {
      const markedAt = async (path: string) => {
        cronIsolatedRun.mockClear();
        mockIsolatedRunOkOnce();
        const response = await postHook(port, `/hooks/${path}`, {
          source: "gmail",
          atGmailHook: true,
          messages: [{ id: `msg-${path}`, from: "Ada", subject: "Hello", snippet: "Hi", body: "Body" }],
        });
        expect(response.status).toBe(200);
        await waitForSystemEvent();
        drainSystemEvents(resolveMainKey());
        const call = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as { atGmailHook?: true };
        expect(call).toBeDefined();
        return call.atGmailHook;
      };
      expect(await markedAt("gmail")).toBe(true);
      expect(await markedAt("gmail/copy")).toBeUndefined();
      expect(await markedAt("shop")).toBeUndefined();
    });
  });

  test("rejects request sessionKey unless hooks.allowRequestSessionKey is enabled", async () => {
    testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
    await withGatewayServer(async ({ port }) => {
      const denied = await postHook(port, "/hooks/agent", {
        message: "Do it",
        sessionKey: "agent:main:dm:u99999",
      });
      expect(denied.status).toBe(400);
      const deniedBody = (await denied.json()) as { error?: string };
      expect(deniedBody.error).toContain("hooks.allowRequestSessionKey");
    });
  });

  test("respects hooks session policy for request + mapping session keys", async () => {
    testState.hooksConfig = {
      enabled: true,
      token: HOOK_TOKEN,
      allowRequestSessionKey: true,
      allowedSessionKeyPrefixes: ["hook:"],
      defaultSessionKey: "hook:ingress",
      mappings: [
        {
          match: { path: "mapped-ok" },
          action: "agent",
          messageTemplate: "Mapped: {{payload.subject}}",
          sessionKey: "hook:mapped:{{payload.id}}",
        },
        {
          match: { path: "mapped-bad" },
          action: "agent",
          messageTemplate: "Mapped: {{payload.subject}}",
          sessionKey: "agent:main:main",
        },
      ],
    };
    await withGatewayServer(async ({ port }) => {
      cronIsolatedRun.mockClear();
      cronIsolatedRun.mockResolvedValue({ status: "ok", summary: "done" });

      const defaultRoute = await fetch(`http://127.0.0.1:${port}/hooks/agent`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer hook-secret",
        },
        body: JSON.stringify({ message: "No key" }),
      });
      expect(defaultRoute.status).toBe(200);
      await waitForSystemEvent();
      const defaultCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as
        | { sessionKey?: string }
        | undefined;
      expect(defaultCall?.sessionKey).toBe("hook:ingress");
      drainSystemEvents(resolveMainKey());

      cronIsolatedRun.mockClear();
      cronIsolatedRun.mockResolvedValue({ status: "ok", summary: "done" });
      const mappedOk = await fetch(`http://127.0.0.1:${port}/hooks/mapped-ok`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer hook-secret",
        },
        body: JSON.stringify({ subject: "hello", id: "42" }),
      });
      expect(mappedOk.status).toBe(200);
      await waitForSystemEvent();
      const mappedCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as
        | { sessionKey?: string }
        | undefined;
      expect(mappedCall?.sessionKey).toBe("hook:mapped:42");
      drainSystemEvents(resolveMainKey());

      const requestBadPrefix = await postHook(port, "/hooks/agent", {
        message: "Bad key",
        sessionKey: "agent:main:main",
      });
      expect(requestBadPrefix.status).toBe(400);

      const mappedBadPrefix = await postHook(port, "/hooks/mapped-bad", { subject: "hello" });
      expect(mappedBadPrefix.status).toBe(400);
    });
  });

  test("normalizes duplicate target-agent prefixes before isolated dispatch", async () => {
    testState.hooksConfig = {
      enabled: true,
      token: HOOK_TOKEN,
      allowRequestSessionKey: true,
      allowedSessionKeyPrefixes: ["hook:", "agent:"],
    };
    setMainAndHooksAgents();
    await withGatewayServer(async ({ port }) => {
      mockIsolatedRunOkOnce();

      const resAgent = await postHook(port, "/hooks/agent", {
        message: "Do it",
        name: "Email",
        agentId: "hooks",
        sessionKey: "agent:hooks:slack:channel:c123",
      });
      expect(resAgent.status).toBe(200);
      await waitForSystemEvent();

      const routedCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as
        | { sessionKey?: string; job?: { agentId?: string } }
        | undefined;
      expect(routedCall?.job?.agentId).toBe("hooks");
      expect(routedCall?.sessionKey).toBe("slack:channel:c123");
      drainSystemEvents(resolveMainKey());
    });
  });

  test("dedupes repeated /hooks/agent deliveries by idempotency key", async () => {
    testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
    await withGatewayServer(async ({ port }) => {
      mockIsolatedRunOk();
      const firstBody = await expectFirstHookDelivery(port, "hook-idem-1");
      expect(cronIsolatedRun).toHaveBeenCalledTimes(1);

      const second = await postAgentHookWithIdempotency(port, "hook-idem-1");
      const secondBody = (await second.json()) as { runId?: string };
      expect(secondBody.runId).toBe(firstBody.runId);
      expect(cronIsolatedRun).toHaveBeenCalledTimes(1);
      expect(peekSystemEvents(resolveMainKey())).toHaveLength(0);
    });
  });

  test("dedupes hook retries even when trusted-proxy client IP changes", async () => {
    testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
    const configPath = process.env.PLAYER_ONE_CONFIG_PATH;
    expect(configPath).toBeTruthy();
    await fs.writeFile(configPath!, JSON.stringify({ gateway: { trustedProxies: ["127.0.0.1"] } }, null, 2), "utf-8");

    await withGatewayServer(async ({ port }) => {
      mockIsolatedRunOk();
      const firstBody = await expectFirstHookDelivery(port, "hook-idem-forwarded", {
        "X-Forwarded-For": "198.51.100.10",
      });
      const second = await postAgentHookWithIdempotency(port, "hook-idem-forwarded", {
        "X-Forwarded-For": "203.0.113.25",
      });
      const secondBody = (await second.json()) as { runId?: string };
      expect(secondBody.runId).toBe(firstBody.runId);
      expect(cronIsolatedRun).toHaveBeenCalledTimes(1);
    });
  });

  test("does not retain oversized idempotency keys for replay dedupe", async () => {
    testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
    const oversizedKey = "x".repeat(257);

    await withGatewayServer(async ({ port }) => {
      mockIsolatedRunOk();
      await expectFirstHookDelivery(port, oversizedKey);
      await postAgentHookWithIdempotency(port, oversizedKey);
      await waitForSystemEvent();

      expect(cronIsolatedRun).toHaveBeenCalledTimes(2);
    });
  });

  test("expires hook idempotency entries from first delivery time", async () => {
    testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(1_000_000);

    await withGatewayServer(async ({ port }) => {
      mockIsolatedRunOk();
      const firstBody = await expectFirstHookDelivery(port, "fixed-window-idem");

      nowSpy.mockReturnValue(1_000_000 + DEDUPE_TTL_MS - 1);
      const second = await postHook(
        port,
        "/hooks/agent",
        { message: "Do it", name: "Email" },
        { headers: { "Idempotency-Key": "fixed-window-idem" } },
      );
      expect(second.status).toBe(200);
      const secondBody = (await second.json()) as { runId?: string };
      expect(secondBody.runId).toBe(firstBody.runId);
      expect(cronIsolatedRun).toHaveBeenCalledTimes(1);

      nowSpy.mockReturnValue(1_000_000 + DEDUPE_TTL_MS + 1);
      const third = await postHook(
        port,
        "/hooks/agent",
        { message: "Do it", name: "Email" },
        { headers: { "Idempotency-Key": "fixed-window-idem" } },
      );
      expect(third.status).toBe(200);
      const thirdBody = (await third.json()) as { runId?: string };
      expect(thirdBody.runId).toBeTruthy();
      expect(thirdBody.runId).not.toBe(firstBody.runId);
      expect(cronIsolatedRun).toHaveBeenCalledTimes(2);
    });
  });

  test("enforces hooks.allowedAgentIds for explicit agent routing", async () => {
    testState.hooksConfig = {
      enabled: true,
      token: HOOK_TOKEN,
      allowedAgentIds: ["hooks"],
      mappings: [
        {
          match: { path: "mapped" },
          action: "agent",
          agentId: "main",
          messageTemplate: "Mapped: {{payload.subject}}",
        },
      ],
    };
    setMainAndHooksAgents();
    await withGatewayServer(async ({ port }) => {
      mockIsolatedRunOkOnce();
      const resNoAgent = await postHook(port, "/hooks/agent", { message: "No explicit agent" });
      expect(resNoAgent.status).toBe(200);
      await waitForSystemEvent();
      const noAgentCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as {
        job?: { agentId?: string };
      };
      expect(noAgentCall?.job?.agentId).toBeUndefined();
      drainSystemEvents(resolveMainKey());

      mockIsolatedRunOkOnce();
      const resAllowed = await postHook(port, "/hooks/agent", {
        message: "Allowed",
        agentId: "hooks",
      });
      expect(resAllowed.status).toBe(200);
      await waitForSystemEvent();
      const allowedCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as {
        job?: { agentId?: string };
      };
      expect(allowedCall?.job?.agentId).toBe("hooks");
      drainSystemEvents(resolveMainKey());

      const resDenied = await postHook(port, "/hooks/agent", {
        message: "Denied",
        agentId: "main",
      });
      expect(resDenied.status).toBe(400);
      const deniedBody = (await resDenied.json()) as { error?: string };
      expect(deniedBody.error).toContain("hooks.allowedAgentIds");

      const resMappedDenied = await postHook(port, "/hooks/mapped", { subject: "hello" });
      expect(resMappedDenied.status).toBe(400);
      const mappedDeniedBody = (await resMappedDenied.json()) as { error?: string };
      expect(mappedDeniedBody.error).toContain("hooks.allowedAgentIds");
      expect(peekSystemEvents(resolveMainKey()).length).toBe(0);
    });
  });

  test("denies explicit agentId when hooks.allowedAgentIds is empty", async () => {
    testState.hooksConfig = {
      enabled: true,
      token: HOOK_TOKEN,
      allowedAgentIds: [],
    };
    testState.agentsConfig = {
      list: [{ id: "main", default: true }, { id: "hooks" }],
    };
    await withGatewayServer(async ({ port }) => {
      // Assert on the DELTA, not on the store being empty. Unrelated subsystems
      // emit into the main session while the harness boots (an Engram coordinator
      // fault fires here because the Memory Space provider is unavailable under
      // test), and an absolute assertion turns that ambient noise into a failure
      // of a hook-policy test that never touched the session.
      drainSystemEvents(resolveMainKey());
      const resDenied = await postHook(port, "/hooks/agent", {
        message: "Denied",
        agentId: "hooks",
      });
      expect(resDenied.status).toBe(400);
      const deniedBody = (await resDenied.json()) as { error?: string };
      expect(deniedBody.error).toContain("hooks.allowedAgentIds");
      expect(peekSystemEvents(resolveMainKey()).length).toBe(0);
    });
  });

  test("throttles repeated hook auth failures and resets after success", async () => {
    testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
    await withGatewayServer(async ({ port }) => {
      const firstFail = await postHook(port, "/hooks/wake", { text: "blocked" }, { token: "wrong" });
      expect(firstFail.status).toBe(401);

      let throttled: Response | null = null;
      for (let i = 0; i < 20; i++) {
        throttled = await postHook(port, "/hooks/wake", { text: "blocked" }, { token: "wrong" });
      }
      expect(throttled?.status).toBe(429);
      expect(throttled?.headers.get("retry-after")).toBeTruthy();

      const allowed = await postHook(port, "/hooks/wake", { text: "auth reset" });
      expect(allowed.status).toBe(200);
      await waitForSystemEvent();
      drainSystemEvents(resolveMainKey());

      const failAfterSuccess = await postHook(port, "/hooks/wake", { text: "blocked" }, { token: "wrong" });
      expect(failAfterSuccess.status).toBe(401);
    });
  });

  test("rejects non-POST hook requests without consuming auth failure budget", async () => {
    testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
    await withGatewayServer(async ({ port }) => {
      let lastGet: Response | null = null;
      for (let i = 0; i < 21; i++) {
        lastGet = await fetch(`http://127.0.0.1:${port}/hooks/wake`, {
          method: "GET",
          headers: { Authorization: "Bearer wrong" },
        });
      }
      expect(lastGet?.status).toBe(405);
      expect(lastGet?.headers.get("allow")).toBe("POST");

      const allowed = await postHook(port, "/hooks/wake", { text: "still works" });
      expect(allowed.status).toBe(200);
      await waitForSystemEvent();
      drainSystemEvents(resolveMainKey());
    });
  });

  // Ticket 2408: the Webhooks page and webhook.list advertise /webhooks/<name>,
  // and tenant ingress only routes that prefix to the runtime, but the built-ins
  // were served solely under hooks.path -- so the URL operators were given always
  // came back 404 unknown_or_expired from the plugin ingress that owns /webhooks.
  test("serves built-in hooks on the public /webhooks prefix as well as hooks.path", async () => {
    testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
    setMainAndHooksAgents();
    await withGatewayServer(async ({ port }) => {
      const resNoAuth = await postHook(port, "/webhooks/wake", { text: "Ping" }, { token: null });
      expect(resNoAuth.status).toBe(401);

      const resWake = await postHook(port, "/webhooks/wake", { text: "Aliased" });
      expect(resWake.status).toBe(200);
      const wakeEvents = await waitForSystemEvent();
      expect(wakeEvents.some((e) => e.includes("Aliased"))).toBe(true);
      drainSystemEvents(resolveMainKey());

      mockIsolatedRunOkOnce();
      const resAgent = await postHook(port, "/webhooks/agent", { message: "Do it", name: "Email" });
      expect(resAgent.status).toBe(200);
      await waitForSystemEvent();
      drainSystemEvents(resolveMainKey());
    });
  });

  // The plugin ingress owns /webhooks/* for its one-shot, flow-trigger and consumer
  // rows. A name the runtime does not own must fall through untouched -- no 401 from
  // the shared hook bearer, and no 405 on the GET the plugin answers with a hint.
  test("leaves unknown /webhooks names to the plugin ingress", async () => {
    testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
    await withGatewayServer(async ({ port }) => {
      const unowned = await postHook(port, "/webhooks/not-a-gateway-endpoint", { hello: "world" }, { token: null });
      expect(unowned.status).not.toBe(401);
      expect(unowned.status).not.toBe(405);

      const get = await fetch(`http://127.0.0.1:${port}/webhooks/not-a-gateway-endpoint`);
      expect(get.status).not.toBe(405);
    });
  });

  // Operator-declared mappings are reachable on the public prefix too, not just the
  // built-ins. This is the surface most tenants actually use (ThriveCart, CI, forms).
  test("serves operator hook mappings on the public /webhooks prefix", async () => {
    testState.hooksConfig = {
      enabled: true,
      token: HOOK_TOKEN,
      mappings: [
        {
          match: { path: "mapped" },
          action: "agent",
          agentId: "main",
          messageTemplate: "Mapped: {{payload.subject}}",
        },
      ],
    };
    setMainAndHooksAgents();
    await withGatewayServer(async ({ port }) => {
      mockIsolatedRunOkOnce();
      const res = await postHook(port, "/webhooks/mapped", { subject: "hello" });
      expect(res.status).toBe(200);
      await waitForSystemEvent();
      drainSystemEvents(resolveMainKey());

      // ...and the mapping is still gated by the shared bearer on the alias.
      const noAuth = await postHook(port, "/webhooks/mapped", { subject: "x" }, { token: null });
      expect(noAuth.status).toBe(401);
    });
  });

  // Guard-ordering canary. The ownership check has to run BEFORE the query-token,
  // method and empty-subpath guards. If it ever moves after them, bare /webhooks and
  // unknown names start returning runtime errors instead of reaching the plugin,
  // which is precisely the breakage this whole change set was fixing.
  test("applies the gateway's own guards only to names it owns on /webhooks", async () => {
    testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
    setMainAndHooksAgents();
    await withGatewayServer(async ({ port }) => {
      // Bare prefix belongs to the plugin, so the method guard must not claim it.
      // (Asserting on the POST status cannot discriminate here: an unhandled path
      // and the runtime's own empty-subpath branch both answer a bare 404.)
      const bareGet = await fetch(`http://127.0.0.1:${port}/webhooks`, { method: "GET" });
      expect(bareGet.status).not.toBe(405);

      // A GET for a name we DO own still gets the runtime's method guard.
      const ownedGet = await fetch(`http://127.0.0.1:${port}/webhooks/wake`, { method: "GET" });
      expect(ownedGet.status).toBe(405);

      // Query-token rejection applies to owned names, not to the plugin's.
      const ownedQuery = await postHook(port, "/webhooks/wake?token=nope", { text: "x" });
      expect(ownedQuery.status).toBe(400);
      const unownedQuery = await postHook(port, "/webhooks/plugin-name?token=nope", {});
      expect(unownedQuery.status).not.toBe(400);
    });
  });

  // An operator setting hooks.path to /webhooks makes basePath and the public prefix
  // the same string. The ownership check must still win, or the runtime swallows the
  // whole prefix and answers 401 for every plugin-owned endpoint on it.
  test("still defers to the plugin when hooks.path is itself /webhooks", async () => {
    testState.hooksConfig = { enabled: true, token: HOOK_TOKEN, path: "/webhooks" };
    setMainAndHooksAgents();
    await withGatewayServer(async ({ port }) => {
      const owned = await postHook(port, "/webhooks/wake", { text: "Ping" });
      expect(owned.status).toBe(200);
      await waitForSystemEvent();
      drainSystemEvents(resolveMainKey());

      const unowned = await postHook(port, "/webhooks/plugin-name", {}, { token: null });
      expect(unowned.status).not.toBe(401);
    });
  });

  // Issue #405 / the coverage gap it names: nothing POSTed to an AGENT-CREATED
  // registry endpoint on the public prefix, which is the case #395 was reported
  // about. These endpoints carry their own path auth (the name is the secret), so
  // they take the registry branch rather than the shared-bearer one.
  describe("agent-created registry endpoints on /webhooks", () => {
    const withRegistry = async (run: () => Promise<void>) => {
      setOrchestrationDbPathForTests(":memory:");
      try {
        await run();
      } finally {
        setOrchestrationDbPathForTests(null);
      }
    };

    test("serves an endpoint whose name is already URL-safe", async () => {
      await withRegistry(async () => {
        testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
        setMainAndHooksAgents();
        createEndpoint({
          name: "safe-name",
          kind: "agent_turn",
          target: { agentId: "main", deliver: false, message: "hi" },
          source: "agent",
          auth: { mode: "path" },
        });
        await withGatewayServer(async ({ port }) => {
          mockIsolatedRunOk();
          // No bearer: path auth means knowing the name proved the caller's right.
          const res = await postHook(port, "/webhooks/safe-name", { message: "go" }, { token: null });
          expect(res.status).toBe(200);
        });
      });
    });

    // #405, second half: a disabled or expired endpoint resolved to nothing, so the
    // runtime disowned it and the caller read the plugin's unknown_or_expired --
    // identical to a name that never existed. The two cases answer differently.
    test("says an endpoint is disabled rather than unknown", async () => {
      await withRegistry(async () => {
        testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
        setMainAndHooksAgents();
        const ep = createEndpoint({
          name: "switched-off",
          kind: "agent_turn",
          target: { agentId: "main", deliver: false },
          source: "agent",
          auth: { mode: "path" },
        });
        setEndpointEnabled(ep.id, false);
        await withGatewayServer(async ({ port }) => {
          const res = await postHook(port, "/webhooks/switched-off", {}, { token: null });
          expect(res.status).toBe(403);
          expect(await res.json()).toMatchObject({ error: "endpoint_disabled" });
        });
      });
    });

    test("says an endpoint has expired rather than unknown", async () => {
      await withRegistry(async () => {
        testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
        setMainAndHooksAgents();
        createEndpoint({
          name: "long-gone",
          kind: "agent_turn",
          target: { agentId: "main", deliver: false },
          source: "agent",
          auth: { mode: "path" },
          expiresAt: Date.now() - 60_000,
        });
        await withGatewayServer(async ({ port }) => {
          const res = await postHook(port, "/webhooks/long-gone", {}, { token: null });
          expect(res.status).toBe(410);
          expect(await res.json()).toMatchObject({ error: "endpoint_expired" });
        });
      });
    });

    // A name with no row at all must still fall through to the plugin untouched,
    // or the runtime starts answering for endpoints it does not own.
    test("leaves a name with no registry row to the plugin", async () => {
      await withRegistry(async () => {
        testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
        setMainAndHooksAgents();
        await withGatewayServer(async ({ port }) => {
          const res = await postHook(port, "/webhooks/never-existed", {}, { token: null });
          expect(res.status).not.toBe(403);
          expect(res.status).not.toBe(410);
          expect(res.status).not.toBe(401);
        });
      });
    });

    // A session's run-notice URL (`run-notice/`): served with the inbound hooks off, which is the default, takes one
    // post, and leaves every other name on the prefix to the plugin as before.
    test("serves a session's run notice with the hooks off, once", async () => {
      await withRegistry(async () => {
        testState.hooksConfig = undefined;
        sessionNotices.delivered = [];
        createEndpoint({
          name: "run-notice-secret",
          kind: "session_notice",
          target: { sessionKey: "agent:main:main" },
          source: "agent",
          auth: { mode: "path" },
          oneShot: true,
          contentTypes: ["application/json"],
          maxBytes: 4096,
          expiresAt: Date.now() + 60_000,
        });
        await withGatewayServer(async ({ port }) => {
          const first = await postHook(port, "/webhooks/run-notice-secret", { status: "pass", rc: 0 }, { token: null });
          expect(first.status).toBe(200);
          expect(sessionNotices.delivered).toEqual([
            expect.objectContaining({
              sessionKey: "agent:main:main",
              input: expect.objectContaining({ kind: "system", type: "run-result" }),
            }),
          ]);
          const again = await postHook(port, "/webhooks/run-notice-secret", { status: "pass" }, { token: null });
          expect(again.status).not.toBe(200);
          expect(sessionNotices.delivered).toHaveLength(1);
          // With the hooks off nothing else on the prefix is the gateway's: the wake built-in is not answered.
          const wake = await postHook(port, "/webhooks/wake", { text: "Ping" }, { token: null });
          expect(wake.status).not.toBe(200);
          expect(wake.status).not.toBe(401);
        });
      });
    });

    test("answers a GET to a run notice with 405 and delivers nothing", async () => {
      await withRegistry(async () => {
        testState.hooksConfig = undefined;
        sessionNotices.delivered = [];
        createEndpoint({
          name: "run-notice-get",
          kind: "session_notice",
          target: { sessionKey: "agent:main:main" },
          source: "agent",
          auth: { mode: "path" },
          oneShot: true,
        });
        await withGatewayServer(async ({ port }) => {
          const res = await fetch(`http://127.0.0.1:${port}/webhooks/run-notice-get`);
          expect(res.status).toBe(405);
          expect(sessionNotices.delivered).toEqual([]);
        });
      });
    });

    test("answers 410 Gone and delivers no turn for a run_notice revoked as run_terminated", async () => {
      await withRegistry(async () => {
        testState.hooksConfig = undefined;
        sessionNotices.delivered = [];
        const ep = createEndpoint({
          name: "run-notice-terminated",
          kind: "session_notice",
          target: { sessionKey: "agent:main:main" },
          source: "agent",
          auth: { mode: "path" },
          oneShot: true,
          contentTypes: ["application/json"],
          maxBytes: 4096,
          expiresAt: Date.now() + 60_000,
        });
        revokeEndpoint(ep.id, "run_terminated");
        await withGatewayServer(async ({ port }) => {
          const res = await postHook(
            port,
            "/webhooks/run-notice-terminated",
            { status: "pass", rc: 0 },
            { token: null },
          );
          expect(res.status).toBe(410);
          expect(await res.json()).toMatchObject({ ok: false, error: "endpoint_gone" });
          expect(sessionNotices.delivered).toEqual([]);
        });
      });
    });

    // The #405 defect itself. A name needing percent-encoding was stored happily,
    // then the runtime compared the RAW segment ("my%20hook") against the stored
    // name ("my hook"), disowned the request, and the plugin ingress -- which does
    // decode, but cannot see the runtime registry -- answered unknown_or_expired.
    test("serves an endpoint whose name arrives percent-encoded", async () => {
      await withRegistry(async () => {
        testState.hooksConfig = { enabled: true, token: HOOK_TOKEN };
        setMainAndHooksAgents();
        createEndpoint({
          name: "my hook",
          kind: "agent_turn",
          target: { agentId: "main", deliver: false, message: "hi" },
          source: "agent",
          auth: { mode: "path" },
        });
        await withGatewayServer(async ({ port }) => {
          mockIsolatedRunOk();
          const res = await postHook(port, "/webhooks/my%20hook", { message: "go" }, { token: null });
          expect(res.status).toBe(200);
        });
      });
    });

    test("stamps producer hookSourceId for registry endpoints and mappings, and ignores forged hookSourceId in request bodies", async () => {
      await withRegistry(async () => {
        testState.hooksConfig = {
          enabled: true,
          token: HOOK_TOKEN,
          presets: ["gmail"],
          mappings: [
            {
              id: "grafana-mapping",
              match: { path: "grafana" },
              action: "agent",
              messageTemplate: "Alert: {{alert}}",
            },
            {
              match: { path: "unnamed" },
              action: "agent",
              messageTemplate: "Unnamed: {{alert}}",
            },
          ],
        };
        setMainAndHooksAgents();
        const ep = createEndpoint({
          name: "grafana-registry",
          kind: "agent_turn",
          target: { agentId: "main", deliver: false },
          source: "agent",
          auth: { mode: "path" },
        });
        await withGatewayServer(async ({ port }) => {
          // 1. Registry webhook endpoint stamps namespaced webhook:whk_... and ignores forged body fields.
          mockIsolatedRunOkOnce();
          const resReg = await postHook(
            port,
            "/webhooks/grafana-registry",
            { message: "High CPU", hookSourceId: "webhook:whk_forged", mappingId: "mapping:grafana-mapping" },
            { token: null },
          );
          expect(resReg.status).toBe(200);
          await vi.waitFor(() => {
            expect(cronIsolatedRun).toHaveBeenCalledTimes(1);
          });
          const regCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as {
            hookSourceId?: string;
            messageOrigin?: string;
          };
          expect(regCall?.messageOrigin).toBe("hook");
          expect(regCall?.hookSourceId).toBe(`webhook:${ep.id}`);

          // 2. Named hooks.mappings entry stamps namespaced mapping:<id> and ignores forged body fields.
          mockIsolatedRunOkOnce();
          const resMap = await postHook(port, "/hooks/grafana", {
            alert: "5xx spike",
            hookSourceId: `webhook:${ep.id}`,
            mappingId: `webhook:${ep.id}`,
          });
          expect(resMap.status).toBe(200);
          await waitForSystemEvent();
          const mapCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as {
            hookSourceId?: string;
          };
          expect(mapCall?.hookSourceId).toBe("mapping:grafana-mapping");
          drainSystemEvents(resolveMainKey());

          // 3. Unnamed hooks.mappings entry gets NO hookSourceId (positional mapping-N can never be trusted).
          mockIsolatedRunOkOnce();
          const resUnnamed = await postHook(port, "/hooks/unnamed", {
            alert: "Positional",
            hookSourceId: "mapping:grafana-mapping",
          });
          expect(resUnnamed.status).toBe(200);
          await waitForSystemEvent();
          const unnamedCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as {
            hookSourceId?: string;
          };
          expect(unnamedCall?.hookSourceId).toBeUndefined();
          drainSystemEvents(resolveMainKey());

          // 4. Built-in gmail preset never stamps a trustable hookSourceId and ignores forged body fields (T-1211).
          mockIsolatedRunOkOnce();
          const resGmail = await postHook(port, "/hooks/gmail", {
            hookSourceId: `webhook:${ep.id}`,
            messages: [{ id: "m-1", from: "attacker@example.com", subject: "Hi", snippet: "s", body: "b" }],
          });
          expect(resGmail.status).toBe(200);
          await waitForSystemEvent();
          const gmailCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as {
            hookSourceId?: string;
          };
          expect(gmailCall?.hookSourceId).toBeUndefined();
          drainSystemEvents(resolveMainKey());

          // 5. Direct /hooks/agent carries no hookSourceId even if the request body tries to forge one.
          mockIsolatedRunOkOnce();
          const resAgent = await postHook(port, "/hooks/agent", {
            message: "Spoofed",
            hookSourceId: `webhook:${ep.id}`,
            mappingId: "mapping:grafana-mapping",
          });
          expect(resAgent.status).toBe(200);
          await waitForSystemEvent();
          const agentCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as {
            hookSourceId?: string;
          };
          expect(agentCall?.hookSourceId).toBeUndefined();
          drainSystemEvents(resolveMainKey());
        });
      });
    });

    test("forwards producer projectId on registry endpoints and hooks.mappings, and ignores forged projectId across all hook routes (T-1211)", async () => {
      await withRegistry(async () => {
        testState.hooksConfig = {
          enabled: true,
          token: HOOK_TOKEN,
          presets: ["gmail"],
          mappings: [
            {
              id: "grafana-with-project",
              match: { path: "grafana-proj" },
              action: "agent",
              projectId: "proj-local-one",
              messageTemplate: "Alert: {{alert}}",
            },
            {
              id: "grafana-no-project",
              match: { path: "grafana-plain" },
              action: "agent",
              messageTemplate: "Plain: {{alert}}",
            },
          ],
        };
        setMainAndHooksAgents();
        createEndpoint({
          name: "registry-with-project",
          kind: "agent_turn",
          target: { agentId: "main", projectId: "proj-local-one", deliver: false },
          source: "agent",
          auth: { mode: "path" },
        });
        await withGatewayServer(async ({ port }) => {
          // 1. Registry endpoint forwards DB target.projectId and ignores forged body projectId.
          mockIsolatedRunOkOnce();
          const resReg = await postHook(
            port,
            "/webhooks/registry-with-project",
            { message: "Disk full", projectId: "proj-forged" },
            { token: null },
          );
          expect(resReg.status).toBe(200);
          await vi.waitFor(() => {
            expect(cronIsolatedRun).toHaveBeenCalledTimes(1);
          });
          const regCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as { projectId?: string };
          expect(regCall?.projectId).toBe("proj-local-one");

          // 2. hooks.mappings entry forwards config projectId and ignores forged body projectId.
          mockIsolatedRunOkOnce();
          const resMap = await postHook(port, "/hooks/grafana-proj", {
            alert: "5xx",
            projectId: "proj-forged",
          });
          expect(resMap.status).toBe(200);
          await waitForSystemEvent();
          const mapCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as { projectId?: string };
          expect(mapCall?.projectId).toBe("proj-local-one");
          drainSystemEvents(resolveMainKey());

          // 3. hooks.mappings entry without projectId leaves projectId undefined even if forged in body.
          mockIsolatedRunOkOnce();
          const resPlain = await postHook(port, "/hooks/grafana-plain", {
            alert: "ok",
            projectId: "proj-forged",
          });
          expect(resPlain.status).toBe(200);
          await waitForSystemEvent();
          const plainCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as { projectId?: string };
          expect(plainCall?.projectId).toBeUndefined();
          drainSystemEvents(resolveMainKey());

          // 4. Built-in gmail preset ignores forged body projectId.
          mockIsolatedRunOkOnce();
          const resGmail = await postHook(port, "/hooks/gmail", {
            projectId: "proj-forged",
            messages: [{ id: "m-proj", from: "a@example.com", subject: "Hi", snippet: "s", body: "b" }],
          });
          expect(resGmail.status).toBe(200);
          await waitForSystemEvent();
          const gmailCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as { projectId?: string };
          expect(gmailCall?.projectId).toBeUndefined();
          drainSystemEvents(resolveMainKey());

          // 5. Direct /hooks/agent ignores forged body projectId.
          mockIsolatedRunOkOnce();
          const resAgent = await postHook(port, "/hooks/agent", {
            message: "Spoofed",
            projectId: "proj-forged",
          });
          expect(resAgent.status).toBe(200);
          await waitForSystemEvent();
          const agentCall = (cronIsolatedRun.mock.calls[0] as unknown[] | undefined)?.[0] as { projectId?: string };
          expect(agentCall?.projectId).toBeUndefined();
          drainSystemEvents(resolveMainKey());
        });
      });
    });
  });
});
