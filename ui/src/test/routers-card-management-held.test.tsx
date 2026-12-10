/** @vitest-environment jsdom */

import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: {
      request,
      onStatus: () => () => {},
      httpBaseUrl: "http://127.0.0.1:18789",
      token: "fixture", // secret-scan-ok -- fixture
    },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => h.gateway,
}));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));

import { RoutersConnectionBlock } from "@/components/settings/pools/RoutersConnectionBlock";
import { managementHeldSentence } from "@/lib/routerManagementHold";

const ROUTER = {
  id: "cliproxy:default",
  provider: "cliproxy",
  name: "CLIProxyAPI",
  baseUrl: "http://127.0.0.1:8317/v1",
  syncedCount: 4,
};

beforeEach(() => {
  h.request.mockReset();
  h.request.mockResolvedValue({ ok: false });
});

afterEach(() => {
  cleanup();
});

describe("Routers card: a refused management key (T-1209)", () => {
  it("says the key was refused, what waits, until when, and that chat carries on", () => {
    const now = Date.UTC(2026, 11, 9, 22, 30);
    const sentence = managementHeldSentence(now + 20 * 60 * 1000, now);
    expect(sentence).toMatch(/refused the management key/);
    expect(sentence).toMatch(/usage, sync and naming are paused for 20 minutes/);
    expect(sentence).toMatch(/Chat through these accounts carries on/);
    expect(managementHeldSentence(now + 20 * 60 * 60 * 1000, now)).toMatch(/are paused until (today|tomorrow) at /);
  });

  it("shows the notice on the card while the key is held, and nothing when it is not", () => {
    const { rerender } = render(
      <RoutersConnectionBlock
        routers={[{ ...ROUTER, managementHeldUntil: Date.now() + 60 * 60 * 1000 }]}
        onSync={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );
    const notice = document.querySelector('[data-router-management-held="cliproxy"]');
    expect(notice?.textContent).toMatch(/refused the management key/);
    // Its own element: the synced-accounts line beside it is unchanged.
    expect(document.body.textContent).toContain("4 synced accounts");

    rerender(<RoutersConnectionBlock routers={[ROUTER]} onSync={vi.fn()} onOpenSettings={vi.fn()} />);
    expect(document.querySelector("[data-router-management-held]")).toBeNull();
  });

  it("says a refused key once: the held-key line, not also #1185's short reason (#1185 merged)", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: {
        instanceId: "cliproxy",
        supported: true,
        enabled: true,
        hasBaseUrl: true,
        routerOriginConfigured: false,
        managementKeyLinked: true,
        defaultPinnedSha256: [],
        ready: false,
        syncFailure: "key_refused",
      },
    });
    const { rerender } = render(
      <RoutersConnectionBlock
        routers={[{ ...ROUTER, managementHeldUntil: Date.now() + 60 * 60 * 1000 }]}
        onSync={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );
    await vi.waitFor(() => expect(h.request).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector("[data-router-management-held]")).not.toBeNull();
    expect(document.querySelector("[data-router-sync-failure]")).toBeNull();
    expect(document.body.textContent?.match(/refused/gi)?.length).toBe(1);

    // Not held (the hold lapsed, or another read set the reason): #1185's short reason says it instead.
    rerender(<RoutersConnectionBlock routers={[ROUTER]} onSync={vi.fn()} onOpenSettings={vi.fn()} />);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector('[data-router-sync-failure="key_refused"]')?.textContent).toMatch(/Management key refused/);
  });

  it("shows the Allow wait first and the held key under it when both apply (#1186 merged)", () => {
    render(
      <RoutersConnectionBlock
        routers={[{ ...ROUTER, stepOffered: true, chatOn: false, managementHeldUntil: Date.now() + 60 * 60 * 1000 }]}
        onSync={vi.fn()}
        onOpenSettings={vi.fn()}
        onFinishSetup={vi.fn()}
      />,
    );
    const allow = document.querySelector('[data-router-allow-wait="cliproxy:default"]');
    const held = document.querySelector('[data-router-management-held="cliproxy"]');
    expect(allow).not.toBeNull();
    expect(held).not.toBeNull();
    expect(allow!.compareDocumentPosition(held!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
