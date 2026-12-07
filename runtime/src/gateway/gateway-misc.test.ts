import * as fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, test, vi } from "vitest";
import { defaultVoiceWakeTriggers } from "../infra/voicewake.js";
import { GatewayClient } from "./client.js";
import { handleControlUiHttpRequest } from "./control-ui.js";
import { DEFAULT_DANGEROUS_NODE_COMMANDS, resolveNodeCommandAllowlist } from "./node-command-policy.js";
import type { RequestFrame } from "./protocol/index.js";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import { createChatRunRegistry } from "./server-chat.js";
import { handleNodeInvokeResult } from "./server-methods/nodes.handlers.invoke-result.js";
import type { GatewayClient as GatewayMethodClient } from "./server-methods/types.js";
import type { GatewayRequestContext, RespondFn } from "./server-methods/types.js";
import { createNodeSubscriptionManager } from "./server-node-subscriptions.js";
import { formatError, normalizeVoiceWakeTriggers } from "./server-utils.js";
import type { GatewayWsClient } from "./server/ws-types.js";

function makeControlUiResponse() {
  const setHeader = vi.fn();
  const end = vi.fn();
  const res = {
    statusCode: 200,
    setHeader,
    end,
  } as unknown as ServerResponse;
  return { res, setHeader, end };
}

/** The shell the fallback serves, with one inline script so its CSP pins a hash. */
const SHELL_HTML = "<!doctype html><html><head><script>window.__boot = 1;</script></head><body></body></html>\n";

/**
 * One request against a bundle root holding only the shell: the status, the
 * last value each header was set to, and the body.
 */
function controlUiRequest(
  root: string,
  url: string,
  options: { method?: "GET" | "HEAD"; basePath?: string; headers?: Record<string, string> } = {},
) {
  const { res, setHeader, end } = makeControlUiResponse();
  const handled = handleControlUiHttpRequest(
    { url, method: options.method ?? "GET", headers: options.headers ?? {} } as unknown as IncomingMessage,
    res,
    { root: { kind: "resolved", path: root }, ...(options.basePath ? { basePath: options.basePath } : {}) },
  );
  const header = (name: string): string | undefined => {
    const calls = setHeader.mock.calls.filter((call) => String(call[0]).toLowerCase() === name.toLowerCase());
    return calls.length > 0 ? String(calls[calls.length - 1]?.[1]) : undefined;
  };
  const chunk = end.mock.calls[0]?.[0];
  return { handled, status: res.statusCode, header, body: chunk === undefined ? undefined : String(chunk) };
}

const wsMockState = vi.hoisted(() => ({
  last: null as { url: unknown; opts: unknown } | null,
}));

vi.mock("ws", () => ({
  WebSocket: class MockWebSocket {
    on = vi.fn();
    close = vi.fn();
    send = vi.fn();

    constructor(url: unknown, opts: unknown) {
      wsMockState.last = { url, opts };
    }
  },
}));

describe("GatewayClient", () => {
  async function withControlUiRoot(
    params: { faviconSvg?: string; indexHtml?: string },
    run: (tmp: string) => Promise<void>,
  ) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-ui-"));
    try {
      await fs.writeFile(path.join(tmp, "index.html"), params.indexHtml ?? "<html></html>\n");
      if (typeof params.faviconSvg === "string") {
        await fs.writeFile(path.join(tmp, "favicon.svg"), params.faviconSvg);
      }
      await run(tmp);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }

  test("uses a large maxPayload for node snapshots", () => {
    wsMockState.last = null;
    const client = new GatewayClient({ url: "ws://127.0.0.1:1" });
    client.start();
    const last = wsMockState.last as { url: unknown; opts: unknown } | null;

    expect(last?.url).toBe("ws://127.0.0.1:1");
    expect(last?.opts).toEqual(expect.objectContaining({ maxPayload: 25 * 1024 * 1024 }));
  });

  it("returns 404 for missing static asset paths instead of SPA fallback", async () => {
    await withControlUiRoot({ faviconSvg: "<svg/>" }, async (tmp) => {
      const { res } = makeControlUiResponse();
      const handled = handleControlUiHttpRequest(
        { url: "/webchat/favicon.svg", method: "GET" } as IncomingMessage,
        res,
        { root: { kind: "resolved", path: tmp } },
      );
      expect(handled).toBe(true);
      expect(res.statusCode).toBe(404);
    });
  });

  it("returns 404 for missing static assets with query strings", async () => {
    await withControlUiRoot({}, async (tmp) => {
      const { res } = makeControlUiResponse();
      const handled = handleControlUiHttpRequest(
        { url: "/webchat/favicon.svg?v=1", method: "GET" } as IncomingMessage,
        res,
        { root: { kind: "resolved", path: tmp } },
      );
      expect(handled).toBe(true);
      expect(res.statusCode).toBe(404);
    });
  });

  it("still serves SPA fallback for extensionless paths under a known route", async () => {
    await withControlUiRoot({}, async (tmp) => {
      const { res } = makeControlUiResponse();
      const handled = handleControlUiHttpRequest({ url: "/chat/main", method: "GET" } as IncomingMessage, res, {
        root: { kind: "resolved", path: tmp },
      });
      expect(handled).toBe(true);
      expect(res.statusCode).toBe(200);
    });
  });

  it("HEAD returns 404 for missing static assets consistent with GET", async () => {
    await withControlUiRoot({}, async (tmp) => {
      const { res } = makeControlUiResponse();
      const handled = handleControlUiHttpRequest(
        { url: "/webchat/favicon.svg", method: "HEAD" } as IncomingMessage,
        res,
        { root: { kind: "resolved", path: tmp } },
      );
      expect(handled).toBe(true);
      expect(res.statusCode).toBe(404);
    });
  });

  it("serves SPA fallback for dotted path segments that are not static assets", async () => {
    await withControlUiRoot({}, async (tmp) => {
      for (const route of ["/agents/jane.doe", "/chat/v2.0", "/settings/v1.2"]) {
        const { res } = makeControlUiResponse();
        const handled = handleControlUiHttpRequest({ url: route, method: "GET" } as IncomingMessage, res, {
          root: { kind: "resolved", path: tmp },
        });
        expect(handled).toBe(true);
        expect(res.statusCode, `expected 200 for ${route}`).toBe(200);
      }
    });
  });

  it("serves SPA fallback for .html paths that do not exist on disk", async () => {
    await withControlUiRoot({}, async (tmp) => {
      const { res } = makeControlUiResponse();
      const handled = handleControlUiHttpRequest({ url: "/chat/foo.html", method: "GET" } as IncomingMessage, res, {
        root: { kind: "resolved", path: tmp },
      });
      expect(handled).toBe(true);
      expect(res.statusCode).toBe(200);
    });
  });
});

// #9: an unknown page path used to answer 200 with the app shell, so a broken
// file or download link looked delivered to anything checking the status. A
// path nothing resolves is now distinguishable, while every real route, the
// legacy redirects and the Sidekick framing keep their 200.
describe("control UI answers for paths nothing resolves (#9)", () => {
  async function withShell(run: (root: string) => Promise<void> | void) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-ui-unknown-"));
    try {
      await fs.writeFile(path.join(root, "index.html"), SHELL_HTML);
      await run(root);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }

  it.each([
    "/this-path-does-not-exist-xyz123",
    "/user/jane.doe",
    "/v2.0",
    "/v1/models",
    "/webchat/chat",
    "/webchat/foo.html",
    "/chatter",
    "/nope/",
    // An escaped slash splits a segment, as it does in nginx's $uri.
    "/x%2Fchat",
  ])("serves the shell with 404 and the security headers at %s", async (url) => {
    await withShell((root) => {
      const r = controlUiRequest(root, url);
      expect(r.handled).toBe(true);
      expect(r.status).toBe(404);
      expect(r.header("Content-Type")).toBe("text/html; charset=utf-8");
      // The app itself, so a person still sees its NotFound page.
      expect(r.body).toBe(SHELL_HTML);
      expect(r.header("Content-Security-Policy")).toMatch(/script-src 'self' 'sha256-[^']+'/u);
      expect(r.header("Content-Security-Policy")).toContain("frame-ancestors 'none'");
      expect(r.header("X-Frame-Options")).toBe("DENY");
      expect(r.header("X-Content-Type-Options")).toBe("nosniff");
      expect(r.header("Referrer-Policy")).toBe("no-referrer");
      expect(r.header("Cache-Control")).toBe("no-cache");
    });
  });

  it("never answers 304 or carries validators for the 404 shell", async () => {
    await withShell((root) => {
      const known = controlUiRequest(root, "/chat/main");
      const etag = known.header("ETag");
      expect(etag).toBeDefined();
      const unknown = controlUiRequest(root, "/nowhere", { headers: { "if-none-match": String(etag) } });
      expect(unknown.status).toBe(404);
      expect(unknown.header("ETag")).toBeUndefined();
      expect(unknown.header("Last-Modified")).toBeUndefined();
      expect(unknown.body).toBe(SHELL_HTML);
    });
  });

  it("answers HEAD on an unknown path with the same 404 and no body", async () => {
    await withShell((root) => {
      const r = controlUiRequest(root, "/nowhere", { method: "HEAD" });
      expect(r.status).toBe(404);
      expect(r.header("Content-Type")).toBe("text/html; charset=utf-8");
      expect(r.body).toBeUndefined();
    });
  });

  it.each([
    "/",
    "/chat",
    "/chat/main",
    "/chat/agent/main/aa/0f2c1e",
    "/Chat/main",
    "/admin",
    "/admin/models/routing",
    "/admin/does-not-exist",
    "/project",
    "/project/knowledge/workspaces",
    "/dashboard",
    "/connect-device?code=abc",
    "/login",
    // Legacy paths redirect inside the app, so the app has to load.
    "/settings",
    "/settings/models",
    "/manage/vault/requests",
    "/usage",
    "/voice",
    "/backups/restore",
    // The Sidekick panel and its viewer.
    "/sidekick",
    "/sidekick/main/1f2e",
    "/sidekick/view?kind=image",
    // A chat route ends in the peer of its session key, and an email sender at
    // a .md, .zip or .mov domain is a real chat, not a missing file.
    "/chat/agent/main/email/default/direct/jane%40clinic.md",
    "/chat/agent/main/email/default/direct/jane%40files.zip",
    "/sidekick/main/key/agent/main/email/default/direct/jane%40studio.mov",
    // So a download extension under a route is the app's to answer.
    "/chat/report.pdf",
    "/chat/report%2Epdf",
    "/admin/export.csv",
    // The raw bytes decoded as nginx decodes $uri: /admin/x.
    "/admin%2Fx",
  ])("keeps 200 for the real route %s", async (url) => {
    await withShell((root) => {
      const r = controlUiRequest(root, url);
      expect(r.status, url).toBe(200);
      expect(r.body, url).toBe(SHELL_HTML);
    });
  });

  it("keeps the Sidekick presentation framing on its routes", async () => {
    await withShell((root) => {
      for (const url of [
        "/chat/main?presentation=compact",
        "/sidekick?presentation=sidebar",
        "/sidekick/view?presentation=viewer",
      ]) {
        const r = controlUiRequest(root, url);
        expect(r.status, url).toBe(200);
        expect(r.header("Content-Security-Policy"), url).toContain("chrome-extension://");
        expect(r.header("X-Frame-Options"), url).toBeUndefined();
      }
      const retired = controlUiRequest(root, "/rider?presentation=sidebar");
      expect(retired.status).toBe(404);
      expect(retired.header("Content-Security-Policy")).not.toContain("chrome-extension://");
    });
  });

  it.each([
    "/x.pdf",
    "/report.ZIP",
    "/files/notes.docx",
    "/files/jane%40clinic.md",
    "/clip.mp3",
    "/a/b.mp4",
    // The bundle's own kinds of file are files under a route too.
    "/chat/missing.js",
    "/chat/assets/index-gone.js",
    "/admin/logo.png",
    // Escapes decoded first: the same answer nginx gives for these bytes.
    "/foo%2Epdf",
    "/chat/missing%2Ejs",
  ])("answers a missing file-like path %s with a plain 404, never the shell", async (url) => {
    await withShell((root) => {
      const r = controlUiRequest(root, url);
      expect(r.handled).toBe(true);
      expect(r.status).toBe(404);
      expect(r.header("Content-Type")).toBe("text/plain; charset=utf-8");
      expect(r.body).toBe("Not Found");
      // The security headers ride on the 404 as on everything else.
      expect(r.header("X-Content-Type-Options")).toBe("nosniff");
      expect(r.header("X-Frame-Options")).toBe("DENY");
    });
  });

  it("still serves a file-like path that exists", async () => {
    await withShell(async (root) => {
      await fs.writeFile(path.join(root, "robots.txt"), "User-agent: *\nDisallow: /\n");
      const r = controlUiRequest(root, "/robots.txt");
      expect(r.status).toBe(200);
      expect(r.body).toBe("User-agent: *\nDisallow: /\n");
    });
  });

  it("reads the route under a basePath", async () => {
    await withShell((root) => {
      expect(controlUiRequest(root, "/webchat/chat/main", { basePath: "/webchat" }).status).toBe(200);
      expect(controlUiRequest(root, "/webchat/", { basePath: "/webchat" }).status).toBe(200);
      expect(controlUiRequest(root, "/webchat/nowhere", { basePath: "/webchat" }).status).toBe(404);
      expect(controlUiRequest(root, "/webchat/report.pdf", { basePath: "/webchat" }).body).toBe("Not Found");
    });
  });
});

type TestSocket = {
  bufferedAmount: number;
  send: (payload: string) => void;
  close: (code: number, reason: string) => void;
};

describe("gateway broadcaster", () => {
  it("filters approval and pairing events by scope", () => {
    const approvalsSocket: TestSocket = {
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
    };
    const pairingSocket: TestSocket = {
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
    };
    const readSocket: TestSocket = {
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
    };

    const clients = new Set<GatewayWsClient>([
      {
        socket: approvalsSocket as unknown as GatewayWsClient["socket"],
        connect: { role: "operator", scopes: ["operator.approvals"] } as GatewayWsClient["connect"],
        connId: "c-approvals",
      },
      {
        socket: pairingSocket as unknown as GatewayWsClient["socket"],
        connect: { role: "operator", scopes: ["operator.pairing"] } as GatewayWsClient["connect"],
        connId: "c-pairing",
      },
      {
        socket: readSocket as unknown as GatewayWsClient["socket"],
        connect: { role: "operator", scopes: ["operator.read"] } as GatewayWsClient["connect"],
        connId: "c-read",
      },
    ]);

    const { broadcast, broadcastToConnIds } = createGatewayBroadcaster({ clients });

    broadcast("exec.approval.requested", { id: "1" });
    broadcast("device.pair.requested", { requestId: "r1" });

    expect(approvalsSocket.send).toHaveBeenCalledTimes(1);
    expect(pairingSocket.send).toHaveBeenCalledTimes(1);
    expect(readSocket.send).toHaveBeenCalledTimes(0);

    broadcastToConnIds("tick", { ts: 1 }, new Set(["c-read"]));
    expect(readSocket.send).toHaveBeenCalledTimes(1);
    expect(approvalsSocket.send).toHaveBeenCalledTimes(1);
    expect(pairingSocket.send).toHaveBeenCalledTimes(1);
  });
});

describe("chat run registry", () => {
  test("queues and removes runs per session", () => {
    const registry = createChatRunRegistry();

    registry.add("s1", { sessionKey: "main", clientRunId: "c1" });
    registry.add("s1", { sessionKey: "main", clientRunId: "c2" });

    expect(registry.peek("s1")?.clientRunId).toBe("c1");
    expect(registry.shift("s1")?.clientRunId).toBe("c1");
    expect(registry.peek("s1")?.clientRunId).toBe("c2");

    expect(registry.remove("s1", "c2")?.clientRunId).toBe("c2");
    expect(registry.peek("s1")).toBeUndefined();
  });
});

describe("late-arriving invoke results", () => {
  test("returns success for unknown invoke ids for both success and error payloads", async () => {
    const nodeId = "node-123";
    const cases = [
      {
        id: "unknown-invoke-id-12345",
        ok: true,
        payloadJSON: JSON.stringify({ result: "late" }),
      },
      {
        id: "another-unknown-invoke-id",
        ok: false,
        error: { code: "FAILED", message: "test error" },
      },
    ] as const;

    for (const params of cases) {
      const respond = vi.fn<RespondFn>();
      const context = {
        nodeRegistry: { handleInvokeResult: () => false },
        logGateway: { debug: vi.fn() },
      } as unknown as GatewayRequestContext;
      const client = {
        connect: { device: { id: nodeId } },
      } as unknown as GatewayMethodClient;

      await handleNodeInvokeResult({
        req: { method: "node.invoke.result" } as unknown as RequestFrame,
        params: { ...params, nodeId } as unknown as Record<string, unknown>,
        client,
        isWebchatConnect: () => false,
        respond,
        context,
      });

      const [ok, rawPayload, error] = respond.mock.lastCall ?? [];
      const payload = rawPayload as { ok?: boolean; ignored?: boolean } | undefined;

      // Late-arriving results return success instead of error to reduce log noise.
      expect(ok).toBe(true);
      expect(error).toBeUndefined();
      expect(payload?.ok).toBe(true);
      expect(payload?.ignored).toBe(true);
    }
  });
});

describe("node subscription manager", () => {
  test("routes events to subscribed nodes", () => {
    const manager = createNodeSubscriptionManager();
    const sent: Array<{
      nodeId: string;
      event: string;
      payloadJSON?: string | null;
    }> = [];
    const sendEvent = (evt: { nodeId: string; event: string; payloadJSON?: string | null }) => sent.push(evt);

    manager.subscribe("node-a", "main");
    manager.subscribe("node-b", "main");
    manager.sendToSession("main", "chat", { ok: true }, sendEvent);

    expect(sent).toHaveLength(2);
    expect(sent.map((s) => s.nodeId).toSorted()).toEqual(["node-a", "node-b"]);
    expect(sent[0].event).toBe("chat");
  });

  test("unsubscribeAll clears session mappings", () => {
    const manager = createNodeSubscriptionManager();
    const sent: string[] = [];
    const sendEvent = (evt: { nodeId: string; event: string }) => sent.push(`${evt.nodeId}:${evt.event}`);

    manager.subscribe("node-a", "main");
    manager.subscribe("node-a", "secondary");
    manager.unsubscribeAll("node-a");
    manager.sendToSession("main", "tick", {}, sendEvent);
    manager.sendToSession("secondary", "tick", {}, sendEvent);

    expect(sent).toEqual([]);
  });
});

describe("resolveNodeCommandAllowlist", () => {
  // A phone answers its own kinds and nothing else (Sidekick Mobile phase 8):
  // the gateway offers exactly those commands to it, and the phone itself
  // refuses each until the person allows that kind there.
  const PHONE_COMMANDS = [
    "photos.latest",
    "photos.pick",
    "documents.pick",
    "location.get",
    "calendar.events",
    "camera.take",
    "contacts.pick",
    "reminders.list",
    "reminders.propose",
    "clipboard.read",
    "place.watch",
    "place.list",
    "place.unwatch",
  ];
  const NEVER_ON_A_PHONE = [
    "contacts.search",
    "contacts.add",
    "sms.search",
    "sms.send",
    "callLog.search",
    "motion.activity",
    "notifications.list",
    "device.info",
    "device.permissions",
    "camera.list",
    "camera.snap",
    "canvas.present",
    "system.notify",
    "system.run",
  ];

  it("offers an iPhone exactly the phone kinds", () => {
    const allow = resolveNodeCommandAllowlist({}, { platform: "ios 26.0", deviceFamily: "iPhone" });
    expect([...allow].toSorted()).toEqual([...PHONE_COMMANDS].toSorted());
    for (const cmd of [...NEVER_ON_A_PHONE, ...DEFAULT_DANGEROUS_NODE_COMMANDS]) {
      expect([cmd, allow.has(cmd)]).toEqual([cmd, false]);
    }
  });

  it("gives a phone a new reminder as reminders.propose, which no default deny list names", () => {
    // The person confirms each one on the phone; reminders.add, the unattended write, stays dangerous.
    expect(DEFAULT_DANGEROUS_NODE_COMMANDS).toContain("reminders.add");
    expect(DEFAULT_DANGEROUS_NODE_COMMANDS).not.toContain("reminders.propose");
    const phone = resolveNodeCommandAllowlist(
      { gateway: { nodes: { denyCommands: [...DEFAULT_DANGEROUS_NODE_COMMANDS] } } },
      { platform: "ios 26.0", deviceFamily: "iPhone" },
    );
    expect(phone.has("reminders.propose")).toBe(true);
  });

  it("offers an Android phone exactly the phone kinds (it declares only those it has)", () => {
    const allow = resolveNodeCommandAllowlist({}, { platform: "android 16", deviceFamily: "Android" });
    expect([...allow].toSorted()).toEqual([...PHONE_COMMANDS].toSorted());
    for (const cmd of NEVER_ON_A_PHONE) {
      expect([cmd, allow.has(cmd)]).toEqual([cmd, false]);
    }
  });

  it("can explicitly allow dangerous commands via allowCommands", () => {
    const allow = resolveNodeCommandAllowlist(
      {
        gateway: {
          nodes: {
            allowCommands: ["camera.snap", "screen.record"],
          },
        },
      },
      { platform: "ios", deviceFamily: "iPhone" },
    );
    expect(allow.has("camera.snap")).toBe(true);
    expect(allow.has("screen.record")).toBe(true);
    expect(allow.has("camera.clip")).toBe(false);
  });

  it("treats unknown/confusable metadata as fail-safe for system.run defaults", () => {
    const allow = resolveNodeCommandAllowlist(
      {},
      {
        platform: "iPhοne",
        deviceFamily: "iPhοne",
      },
    );

    expect(allow.has("system.run")).toBe(false);
    expect(allow.has("system.which")).toBe(false);
    expect(allow.has("system.notify")).toBe(true);
  });

  it("normalizes dotted-I platform values to iOS classification", () => {
    const allow = resolveNodeCommandAllowlist(
      {},
      {
        platform: "İOS",
        deviceFamily: "iPhone",
      },
    );

    expect(allow.has("system.run")).toBe(false);
    expect(allow.has("system.which")).toBe(false);
    expect(allow.has("photos.latest")).toBe(true);
  });
});

describe("normalizeVoiceWakeTriggers", () => {
  test("returns defaults when input is empty", () => {
    expect(normalizeVoiceWakeTriggers([])).toEqual(defaultVoiceWakeTriggers());
    expect(normalizeVoiceWakeTriggers(null)).toEqual(defaultVoiceWakeTriggers());
  });

  test("trims and limits entries", () => {
    const result = normalizeVoiceWakeTriggers(["  hello  ", "", "world"]);
    expect(result).toEqual(["hello", "world"]);
  });
});

describe("formatError", () => {
  test("prefers message for Error", () => {
    expect(formatError(new Error("boom"))).toBe("boom");
  });

  test("handles status/code", () => {
    expect(formatError({ status: 500, code: "EPIPE" })).toBe("status=500 code=EPIPE");
    expect(formatError({ status: 404 })).toBe("status=404 code=unknown");
    expect(formatError({ code: "ENOENT" })).toBe("status=unknown code=ENOENT");
  });
});
