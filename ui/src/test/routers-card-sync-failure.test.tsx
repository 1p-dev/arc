/** @vitest-environment jsdom */

// T-1209: the Routers card says why a router's accounts are not listed, beside "0 synced accounts".

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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

vi.mock("@/gateway/hooks", () => ({ useGateway: () => h.gateway }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));

import { RoutersConnectionBlock } from "@/components/settings/pools/RoutersConnectionBlock";

afterEach(() => {
  cleanup();
  h.request.mockReset();
});

function statusWith(extra: Record<string, unknown>) {
  return {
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
      ...extra,
    },
  };
}

async function cardLine(extra: Record<string, unknown>): Promise<string> {
  h.request.mockResolvedValue(statusWith(extra));
  render(
    <RoutersConnectionBlock
      routers={[{ id: "cliproxy:default", provider: "cliproxy", name: "CLIProxyAPI", baseUrl: "https://router.example.test/v1", syncedCount: 0 }]}
      onSync={vi.fn()}
      onOpenSettings={vi.fn()}
    />,
  );
  await vi.waitFor(() => expect(h.request).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 0));
  return document.querySelector("[data-router-connection-card] p")?.textContent ?? "";
}

describe("Routers card: why accounts are not listed", () => {
  it.each([
    ["no_key", "No management key."],
    ["key_refused", "Management key refused."],
    ["redirect_to_signin", "The router's admin API is behind a sign-in page, so its accounts can't be listed."],
    ["unreachable", "Management not reachable."],
    ["client_key_refused", "Client key refused. Models could not be listed."],
    ["client_key_missing", "Router needs a client key. Models could not be listed."],
    ["models_unreadable", "Router did not return a model list."],
  ])("%s", async (syncFailure, text) => {
    const line = await cardLine({ syncFailure });
    expect(line).toContain("0 synced accounts");
    expect(line).toContain(text);
  });

  it("says nothing more when the last read worked", async () => {
    const line = await cardLine({});
    expect(line).toContain("0 synced accounts");
    expect(document.querySelector("[data-router-sync-failure]")).toBeNull();
  });
});
