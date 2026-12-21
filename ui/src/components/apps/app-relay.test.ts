import { describe, expect, it, vi } from "vitest";
import { GatewayRequestError } from "@/gateway/requestError";
import type { ResponseFrame } from "@/gateway/types";
import { APP_HOST_ERRORS, type AppPortMessage } from "./app-frame-protocol";
import { APP_MAX_IN_FLIGHT, isRefusedAppMethod, relayAppPort, type PortLike } from "./app-relay";

function fakePort() {
  const sent: AppPortMessage[] = [];
  const port: PortLike & { sent: AppPortMessage[]; closed: boolean; deliver: (data: unknown) => void } = {
    sent,
    closed: false,
    onmessage: null,
    postMessage: (message) => sent.push(message),
    close() {
      port.closed = true;
    },
    deliver(data) {
      port.onmessage?.({ data } as MessageEvent);
    },
  };
  return port;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const ok = (payload: unknown): ResponseFrame => ({ type: "res", id: "x", ok: true, payload });

describe("the relay between an app's port and the app's own connection", () => {
  it("sends a request on the app's connection and answers the frame with what the runtime said", async () => {
    const port = fakePort();
    const request = vi.fn(async () => ok({ ok: true, rootKey: "agent:main:main" }));
    relayAppPort(port, { request });
    port.deliver({ t: "req", id: "1", method: "arc.tree", params: { sessionKey: "agent:main:main" } });
    await flush();
    expect(request).toHaveBeenCalledWith("arc.tree", { sessionKey: "agent:main:main" });
    expect(port.sent).toEqual([{ t: "res", id: "1", ok: true, payload: { ok: true, rootKey: "agent:main:main" } }]);
  });

  it("passes a refusal from the runtime on as the frame's error", async () => {
    const port = fakePort();
    const request = vi.fn(async (): Promise<ResponseFrame> => ({ type: "res", id: "x", ok: false, error: { code: "FORBIDDEN", message: "missing scope" } }));
    relayAppPort(port, { request });
    port.deliver({ t: "req", id: 7, method: "exec.approvals.set", params: {} });
    await flush();
    expect(port.sent).toEqual([{ t: "res", id: 7, ok: false, payload: undefined, error: { code: "FORBIDDEN", message: "missing scope" } }]);
  });

  it("never relays connect or apps.session.*, however they are spelt, and answers not allowed", async () => {
    const port = fakePort();
    const request = vi.fn(async () => ok({}));
    relayAppPort(port, { request });
    const names = ["connect", " Connect ", "apps.session.mint", "apps.session.renew", "APPS.SESSION.MINT", "apps.session", "apps.session.anything"];
    names.forEach((method, i) => port.deliver({ t: "req", id: i, method, params: {} }));
    await flush();
    expect(request).not.toHaveBeenCalled();
    expect(port.sent).toHaveLength(names.length);
    for (const message of port.sent) {
      expect(message).toMatchObject({ t: "res", ok: false, error: { code: APP_HOST_ERRORS.notAllowed } });
    }
  });

  it("relays methods that only look like the refused ones (control)", () => {
    expect(isRefusedAppMethod("apps.sessions.list")).toBe(false);
    expect(isRefusedAppMethod("apps.get")).toBe(false);
    expect(isRefusedAppMethod("connected")).toBe(false);
  });

  it("answers a malformed request that has an id, and drops one that has none", async () => {
    const port = fakePort();
    const request = vi.fn(async () => ok({}));
    relayAppPort(port, { request });
    port.deliver({ t: "req", id: "a", method: "" });
    port.deliver({ t: "req", id: "b", method: 4 });
    port.deliver({ t: "req", id: "c", method: "arc.tree", params: ["not", "an", "object"] });
    port.deliver({ t: "req", id: "d", method: "x".repeat(201) });
    port.deliver({ t: "req", method: "arc.tree" });
    port.deliver({ t: "req", id: "z".repeat(129), method: "arc.tree" });
    port.deliver({ t: "res", id: "e", ok: true });
    port.deliver(null);
    port.deliver("req");
    await flush();
    expect(request).not.toHaveBeenCalled();
    expect(port.sent.map((m) => (m as { id: unknown }).id)).toEqual(["a", "b", "c", "d"]);
    for (const message of port.sent) expect(message).toMatchObject({ ok: false, error: { code: APP_HOST_ERRORS.invalidRequest } });
  });

  it("answers a request the connection gave no answer to with the reason, so the frame is never left waiting", async () => {
    const port = fakePort();
    const request = vi.fn(async (): Promise<ResponseFrame> => {
      throw new GatewayRequestError("Not connected", "not_connected");
    });
    relayAppPort(port, { request });
    port.deliver({ t: "req", id: "1", method: "arc.tree" });
    await flush();
    expect(request).toHaveBeenCalledWith("arc.tree", {});
    expect(port.sent).toEqual([{ t: "res", id: "1", ok: false, error: { code: "not_connected", message: "Not connected" } }]);
  });

  it("holds an app to a bounded number of requests waiting at once", async () => {
    const port = fakePort();
    const request = vi.fn(() => new Promise<ResponseFrame>(() => {}));
    relayAppPort(port, { request });
    for (let i = 0; i <= APP_MAX_IN_FLIGHT; i += 1) port.deliver({ t: "req", id: i, method: "arc.tree" });
    await flush();
    expect(request).toHaveBeenCalledTimes(APP_MAX_IN_FLIGHT);
    expect(port.sent).toEqual([expect.objectContaining({ id: APP_MAX_IN_FLIGHT, ok: false, error: expect.objectContaining({ code: APP_HOST_ERRORS.tooManyRequests }) })]);
  });

  it("closes the port, and sends and relays nothing after", async () => {
    const port = fakePort();
    const request = vi.fn(async () => ok({}));
    const relay = relayAppPort(port, { request });
    relay.close();
    expect(port.closed).toBe(true);
    expect(port.onmessage).toBeNull();
    relay.send({ t: "status", status: "connected" });
    port.deliver({ t: "req", id: "1", method: "arc.tree" });
    await flush();
    expect(request).not.toHaveBeenCalled();
    expect(port.sent).toEqual([]);
  });

  it("hands an ask to open to the page, never to the gateway, and answers it nothing", async () => {
    const port = fakePort();
    const request = vi.fn(async () => ok({}));
    const onOpen = vi.fn();
    relayAppPort(port, { request }, { onOpen });
    port.deliver({ t: "open", kind: "chat", ref: "agent:main:main" });
    port.deliver({ t: "open", kind: "chat", ref: "agent:main:main", draft: "The second logo." });
    port.deliver({ t: "open", kind: "agent", ref: "arc-coder" });
    port.deliver({ t: "open", kind: "job", ref: "job_1" });
    await flush();
    expect(onOpen.mock.calls).toEqual([
      [{ kind: "chat", ref: "agent:main:main" }],
      [{ kind: "chat", ref: "agent:main:main", draft: "The second logo." }],
      [{ kind: "agent", ref: "arc-coder" }],
      [{ kind: "job", ref: "job_1" }],
    ]);
    expect(request).not.toHaveBeenCalled();
    expect(port.sent).toEqual([]);
  });

  it("drops a forged or hostile ask to open, unanswered, and keeps relaying requests after it", async () => {
    const port = fakePort();
    const request = vi.fn(async () => ok({ ok: true }));
    const onOpen = vi.fn();
    relayAppPort(port, { request }, { onOpen });
    for (const data of [
      { t: "open", chat: "agent:main:main" },
      { t: "open", kind: "chat", ref: "/admin" },
      { t: "open", kind: "chat", ref: "agent:main:../../admin" },
      { t: "open", kind: "chat", ref: "agent:main" },
      { t: "open", kind: "agent", ref: "../admin" },
      { t: "open", kind: "page", ref: "/admin" },
      { t: "open", kind: "chat", ref: "agent:main:main", method: "sessions.delete" },
      { t: "open", kind: "agent", ref: "main", draft: "Yes." },
      { t: "open", kind: "chat", ref: "agent:main:main", draft: "Yes ‮" },
      { t: "open", id: "1", method: "chat.send" },
    ]) {
      port.deliver(data);
    }
    port.deliver({ t: "req", id: "2", method: "arc.tree", params: {} });
    await flush();
    expect(onOpen).not.toHaveBeenCalled();
    expect(request.mock.calls).toEqual([["arc.tree", {}]]);
    expect(port.sent).toEqual([{ t: "res", id: "2", ok: true, payload: { ok: true } }]);
  });

  it("hands the view an app says it shows to the page, rebuilt, and answers it nothing", async () => {
    const port = fakePort();
    const request = vi.fn(async () => ok({}));
    const onView = vi.fn();
    relayAppPort(port, { request }, { onView });
    port.deliver({ t: "view", query: "chat=agent:main:main&tab=organization" });
    port.deliver({ t: "view", query: "" });
    await flush();
    expect(onView.mock.calls).toEqual([["chat=agent%3Amain%3Amain&tab=organization"], [""]]);
    expect(request).not.toHaveBeenCalled();
    expect(port.sent).toEqual([]);
  });

  it("drops a view that is not exactly a plain query, unanswered", async () => {
    const port = fakePort();
    const request = vi.fn(async () => ok({}));
    const onView = vi.fn();
    relayAppPort(port, { request }, { onView });
    for (const data of [
      { t: "view" },
      { t: "view", query: 1 },
      { t: "view", query: "tab=organization", href: "/admin" },
      { t: "view", query: "Tab=x" },
      { t: "view", query: "tab=%0A" },
      { t: "view", id: "3", method: "arc.tree" },
    ]) {
      port.deliver(data);
    }
    await flush();
    expect(onView).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(port.sent).toEqual([]);
  });

  it("hands a pop-out to the page only when it is exactly { t: popout }, and answers it nothing", async () => {
    const port = fakePort();
    const request = vi.fn(async () => ok({}));
    const onPopout = vi.fn();
    relayAppPort(port, { request }, { onPopout });
    port.deliver({ t: "popout", href: "https://evil.example.com/" });
    port.deliver({ t: "popout", id: "4", method: "arc.tree" });
    expect(onPopout).not.toHaveBeenCalled();
    port.deliver({ t: "popout" });
    await flush();
    expect(onPopout).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
    expect(port.sent).toEqual([]);
  });

  it("drops the page's own kinds when the page did not ask to hear them", async () => {
    const port = fakePort();
    const request = vi.fn(async () => ok({}));
    relayAppPort(port, { request });
    port.deliver({ t: "open", kind: "chat", ref: "agent:main:main" });
    port.deliver({ t: "view", query: "tab=organization" });
    port.deliver({ t: "popout" });
    await flush();
    expect(request).not.toHaveBeenCalled();
    expect(port.sent).toEqual([]);
  });

  it("never relays a theme the frame sends: it is the host's to say", async () => {
    const port = fakePort();
    const request = vi.fn(async () => ok({}));
    relayAppPort(port, { request });
    port.deliver({ t: "theme", mode: "dark" });
    await flush();
    expect(request).not.toHaveBeenCalled();
    expect(port.sent).toEqual([]);
  });

  it("ignores unwired count messages while keeping view messages intact", async () => {
    const port = fakePort();
    const request = vi.fn(async () => ok({}));
    const onView = vi.fn();
    relayAppPort(port, { request }, { onView });
    port.deliver({ t: "count", view: "tasks", n: 3 });
    port.deliver({ t: "view", query: "tab=tasks" });
    await flush();
    expect(onView).toHaveBeenCalledTimes(1);
    expect(onView).toHaveBeenCalledWith("tab=tasks");
    expect(request).not.toHaveBeenCalled();
    expect(port.sent).toEqual([]);
  });

  it("hands valid view counts to the page and drops malformed ones unanswered", async () => {
    const port = fakePort();
    const request = vi.fn(async () => ok({}));
    const onCount = vi.fn();
    relayAppPort(port, { request }, { onCount });
    port.deliver({ t: "count", view: "tasks", n: 0 });
    port.deliver({ t: "count", view: "tasks", n: 12 });
    for (const bad of [
      { t: "count", view: "Tasks", n: 1 },
      { t: "count", view: "", n: 1 },
      { t: "count", view: "tasks", n: -1 },
      { t: "count", view: "tasks", n: 1.5 },
      { t: "count", view: "tasks", n: Number.NaN },
      { t: "count", view: "tasks", n: "3" },
      { t: "count", view: "tasks", n: 3, extra: true },
    ]) {
      port.deliver(bad);
    }
    await flush();
    expect(onCount.mock.calls).toEqual([
      ["tasks", 0],
      ["tasks", 12],
    ]);
    expect(request).not.toHaveBeenCalled();
    expect(port.sent).toEqual([]);
  });
});
