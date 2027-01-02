import { afterEach, describe, expect, it } from "vitest";
import type { CdpRelayEndpoint } from "../../browser/cdp-relay/endpoint.js";
import {
  clearRelaySnapshotRefs,
  hasLiveRelaySnapshotRefs,
  noteRelaySnapshotRefs,
  proxyRequestAttachesPage,
  requestUsesSnapshotRefs,
  resetRelaySnapshotRefsForTests,
  shouldReuseLiveRelayForRequest,
} from "./browser-tool.relay-refs.js";

function fakeEndpoint(overrides: Partial<CdpRelayEndpoint> = {}): CdpRelayEndpoint {
  return {
    closed: false,
    tabId: 1234,
    ...overrides,
  } as CdpRelayEndpoint;
}

afterEach(() => {
  resetRelaySnapshotRefsForTests();
});

describe("requestUsesSnapshotRefs", () => {
  it("recognizes single-action refs, drag refs, fill fields, batches, screenshots and cover checks", () => {
    expect(requestUsesSnapshotRefs({ method: "POST", path: "/act", body: { kind: "click", ref: "e7" } })).toBe(true);
    expect(
      requestUsesSnapshotRefs({ method: "POST", path: "/act", body: { kind: "drag", startRef: "e1", endRef: "e2" } }),
    ).toBe(true);
    expect(
      requestUsesSnapshotRefs({
        method: "POST",
        path: "/act",
        body: { kind: "fill", fields: [{ ref: "e4", type: "text", value: "x" }] },
      }),
    ).toBe(true);
    expect(
      requestUsesSnapshotRefs({
        method: "POST",
        path: "/act",
        body: {
          kind: "batch",
          actions: [
            { kind: "press", key: "Tab" },
            { kind: "click", ref: "e5" },
          ],
        },
      }),
    ).toBe(true);
    expect(requestUsesSnapshotRefs({ method: "POST", path: "/screenshot", body: { ref: "e7" } })).toBe(true);
    expect(requestUsesSnapshotRefs({ method: "POST", path: "/cover", body: { ref: "e7" } })).toBe(true);
    expect(requestUsesSnapshotRefs({ method: "POST", path: "/hooks/file-chooser", body: { inputRef: "e9" } })).toBe(
      true,
    );
  });

  it("ignores non-ref actions and read routes", () => {
    expect(requestUsesSnapshotRefs({ method: "GET", path: "/snapshot" })).toBe(false);
    expect(requestUsesSnapshotRefs({ method: "POST", path: "/act", body: { kind: "press", key: "Enter" } })).toBe(
      false,
    );
    expect(
      requestUsesSnapshotRefs({ method: "POST", path: "/act", body: { kind: "click", selector: "button.save" } }),
    ).toBe(false);
    expect(requestUsesSnapshotRefs({ method: "POST", path: "/screenshot", body: { fullPage: true } })).toBe(false);
  });
});

describe("shouldReuseLiveRelayForRequest", () => {
  it("keeps ref-bearing and same-tab ref-free page-attaching requests on the live relay", () => {
    expect(shouldReuseLiveRelayForRequest({ method: "POST", path: "/act", body: { kind: "click", ref: "e7" } })).toBe(
      true,
    );
    expect(shouldReuseLiveRelayForRequest({ method: "POST", path: "/screenshot", body: {} })).toBe(true);
    expect(shouldReuseLiveRelayForRequest({ method: "POST", path: "/screenshot", body: { fullPage: true } })).toBe(
      true,
    );
    expect(shouldReuseLiveRelayForRequest({ method: "POST", path: "/quiet", body: { quietMs: 300 } })).toBe(true);
    expect(shouldReuseLiveRelayForRequest({ method: "POST", path: "/cover", body: {} })).toBe(true);
    expect(
      shouldReuseLiveRelayForRequest({ method: "POST", path: "/act", body: { kind: "press", key: "Enter" } }),
    ).toBe(true);
    expect(shouldReuseLiveRelayForRequest({ method: "POST", path: "/act", body: { kind: "wait", timeMs: 100 } })).toBe(
      true,
    );
    expect(
      shouldReuseLiveRelayForRequest({ method: "POST", path: "/hooks/file-chooser", body: { inputRef: "e9" } }),
    ).toBe(true);
  });

  it("lets snapshots, navigations, tab closes and non-attaching routes leave the relay", () => {
    expect(shouldReuseLiveRelayForRequest({ method: "GET", path: "/snapshot" })).toBe(false);
    expect(shouldReuseLiveRelayForRequest({ method: "POST", path: "/navigate", body: { url: "https://a.test" } })).toBe(
      false,
    );
    expect(shouldReuseLiveRelayForRequest({ method: "POST", path: "/act", body: { kind: "close" } })).toBe(false);
    expect(shouldReuseLiveRelayForRequest({ method: "GET", path: "/" })).toBe(false);
    expect(shouldReuseLiveRelayForRequest({ method: "GET", path: "/tabs" })).toBe(false);
    expect(
      shouldReuseLiveRelayForRequest({ method: "POST", path: "/tabs/open", body: { url: "https://a.test" } }),
    ).toBe(false);
  });
});

describe("proxyRequestAttachesPage", () => {
  it("distinguishes page-attaching routes from non-attaching status and tab routes", () => {
    expect(proxyRequestAttachesPage({ method: "GET", path: "/snapshot" })).toBe(true);
    expect(proxyRequestAttachesPage({ method: "POST", path: "/act", body: { kind: "click", ref: "e1" } })).toBe(true);
    expect(proxyRequestAttachesPage({ method: "POST", path: "/navigate", body: { url: "https://a.test" } })).toBe(true);
    expect(proxyRequestAttachesPage({ method: "POST", path: "/screenshot", body: {} })).toBe(true);
    expect(proxyRequestAttachesPage({ method: "POST", path: "/cover", body: { ref: "e1" } })).toBe(true);
    expect(proxyRequestAttachesPage({ method: "POST", path: "/quiet", body: {} })).toBe(true);

    expect(proxyRequestAttachesPage({ method: "GET", path: "/" })).toBe(false);
    expect(proxyRequestAttachesPage({ method: "GET", path: "/tabs" })).toBe(false);
    expect(proxyRequestAttachesPage({ method: "POST", path: "/tabs/open", body: { url: "https://a.test" } })).toBe(
      false,
    );
    expect(proxyRequestAttachesPage({ method: "POST", path: "/act", body: { kind: "close" } })).toBe(false);
  });
});

describe("relay snapshot ref ownership", () => {
  it("matches only while the recorded endpoint is live and matches the chat and tab", () => {
    const endpoint = fakeEndpoint({ tabId: 1234 });
    let live: CdpRelayEndpoint | undefined = endpoint;
    const getLiveEndpoint = () => live;

    noteRelaySnapshotRefs({ nodeId: "n1", endpoint, sessionKey: "agent:main:a" });
    expect(hasLiveRelaySnapshotRefs({ nodeId: "n1", tabId: 1234, sessionKey: "agent:main:a", getLiveEndpoint })).toBe(
      true,
    );
    expect(hasLiveRelaySnapshotRefs({ nodeId: "n1", sessionKey: "agent:main:a", getLiveEndpoint })).toBe(true);
    expect(hasLiveRelaySnapshotRefs({ nodeId: "n1", tabId: 5678, sessionKey: "agent:main:a", getLiveEndpoint })).toBe(
      false,
    );
    expect(hasLiveRelaySnapshotRefs({ nodeId: "n1", tabId: 1234, sessionKey: "agent:main:b", getLiveEndpoint })).toBe(
      false,
    );
    expect(
      hasLiveRelaySnapshotRefs({
        nodeId: "n1",
        tabId: 1234,
        requireTabId: true,
        sessionKey: "agent:main:a",
        getLiveEndpoint,
      }),
    ).toBe(true);
    expect(
      hasLiveRelaySnapshotRefs({
        nodeId: "n1",
        requireTabId: true,
        sessionKey: "agent:main:a",
        getLiveEndpoint,
      }),
    ).toBe(false);
    expect(
      hasLiveRelaySnapshotRefs({
        nodeId: "n1",
        tabId: 5678,
        requireTabId: true,
        sessionKey: "agent:main:a",
        getLiveEndpoint,
      }),
    ).toBe(false);

    const unnamed = fakeEndpoint({ tabId: undefined });
    noteRelaySnapshotRefs({ nodeId: "n-unnamed", endpoint: unnamed, sessionKey: "agent:main:a" });
    expect(
      hasLiveRelaySnapshotRefs({
        nodeId: "n-unnamed",
        tabId: 1234,
        requireTabId: true,
        sessionKey: "agent:main:a",
        getLiveEndpoint: () => unnamed,
      }),
    ).toBe(false);

    live = fakeEndpoint({ tabId: 1234 });
    expect(hasLiveRelaySnapshotRefs({ nodeId: "n1", tabId: 1234, sessionKey: "agent:main:a", getLiveEndpoint })).toBe(
      false,
    );
  });

  it("clears when cleared explicitly or when the endpoint closes", () => {
    const endpoint = fakeEndpoint({ tabId: 1234 });
    noteRelaySnapshotRefs({ nodeId: "n1", endpoint, sessionKey: "agent:main:a" });
    clearRelaySnapshotRefs("n1");
    expect(
      hasLiveRelaySnapshotRefs({
        nodeId: "n1",
        tabId: 1234,
        sessionKey: "agent:main:a",
        getLiveEndpoint: () => endpoint,
      }),
    ).toBe(false);

    const closed = fakeEndpoint({ tabId: 1234, closed: true });
    noteRelaySnapshotRefs({ nodeId: "n2", endpoint: closed, sessionKey: "agent:main:a" });
    expect(
      hasLiveRelaySnapshotRefs({
        nodeId: "n2",
        tabId: 1234,
        sessionKey: "agent:main:a",
        getLiveEndpoint: () => closed,
      }),
    ).toBe(false);
  });
});
