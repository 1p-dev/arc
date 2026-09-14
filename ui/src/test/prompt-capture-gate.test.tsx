/** @vitest-environment jsdom */

import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * `diagnostics.promptCapture` is off by default (operator, 2026-09-14), and
 * with it off the Observe page is not part of the site: no nav entry, no
 * admin-search hit, and the route answers not-found rather than loading a page
 * that can only say "nothing here". This pins both halves -- the gate value the
 * UI reads from the runtime, and the navigation that consumes it.
 */

const state = vi.hoisted(() => ({
  status: "connected" as string,
  request: vi.fn(async (_method: string, _params: unknown) => ({
    ok: true,
    payload: {} as Record<string, unknown>,
  })),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: state.request }),
  useGatewayStatus: () => ({ status: state.status, error: null }),
}));

import {
  ADMIN_NAV,
  filterNavTree,
  type NavGates,
} from "@/components/nav/nav-tree";
import { searchAdminPages } from "@/lib/admin-search";
import {
  clearPromptCaptureCache,
  usePromptCaptureEnabled,
} from "@/hooks/usePromptCaptureEnabled";

function gates(promptCapture: boolean): NavGates {
  return {
    projects: true,
    concreteProject: true,
    advanced: true,
    development: true,
    promptCapture,
  };
}

function routes(tree: ReturnType<typeof filterNavTree>): string[] {
  return tree
    .flatMap((node) => [
      node.to,
      ...(node.children ?? []).map((child) => child.to),
    ])
    .filter(Boolean) as string[];
}

beforeEach(() => {
  clearPromptCaptureCache();
  state.status = "connected";
  state.request.mockReset();
});

describe("the Observe page's navigation gate", () => {
  it("drops the entry when prompt capture is off, and offers it when on", () => {
    expect(routes(filterNavTree(ADMIN_NAV, gates(false)))).not.toContain(
      "/admin/observe",
    );
    // CONTROL: everything else about the gates is identical, so the absence
    // above is the switch and not the Developer group being hidden.
    expect(routes(filterNavTree(ADMIN_NAV, gates(true)))).toContain(
      "/admin/observe",
    );
  });

  it("keeps it out of admin search too, so the page cannot be reached by typing", () => {
    expect(searchAdminPages("observe", gates(false))).toHaveLength(0);
    expect(searchAdminPages("observe", gates(true)).map((r) => r.to)).toContain(
      "/admin/observe",
    );
  });
});

describe("usePromptCaptureEnabled", () => {
  it("reads diagnostics.promptCapture from the runtime config", async () => {
    state.request.mockResolvedValue({
      ok: true,
      payload: { config: { diagnostics: { promptCapture: true } } },
    });
    const { result } = renderHook(() => usePromptCaptureEnabled());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.enabled).toBe(true);
    expect(state.request).toHaveBeenCalledWith("config.get", {});
  });

  it("reads a config without the key, a refusal and a disconnected gateway as OFF", async () => {
    state.request.mockResolvedValue({
      ok: true,
      payload: { config: { diagnostics: {} } },
    });
    const absent = renderHook(() => usePromptCaptureEnabled());
    await waitFor(() => expect(absent.result.current.loading).toBe(false));
    expect(absent.result.current.enabled).toBe(false);

    clearPromptCaptureCache();
    state.request.mockResolvedValue({
      ok: false,
      payload: { error: "denied" },
    });
    const refused = renderHook(() => usePromptCaptureEnabled());
    await waitFor(() => expect(refused.result.current.loading).toBe(false));
    expect(refused.result.current.enabled).toBe(false);

    clearPromptCaptureCache();
    state.status = "connecting";
    state.request.mockResolvedValue({
      ok: true,
      payload: { config: { diagnostics: { promptCapture: true } } },
    });
    const offline = renderHook(() => usePromptCaptureEnabled());
    // Nothing is asked of a gateway that is not there, and unknown is off.
    expect(offline.result.current.enabled).toBe(false);
    expect(offline.result.current.loading).toBe(true);
  });

  it("asks the gateway once, however many callers there are", async () => {
    state.request.mockResolvedValue({
      ok: true,
      payload: { config: { diagnostics: { promptCapture: true } } },
    });
    const first = renderHook(() => usePromptCaptureEnabled());
    const second = renderHook(() => usePromptCaptureEnabled());
    await waitFor(() => expect(first.result.current.loading).toBe(false));
    await waitFor(() => expect(second.result.current.loading).toBe(false));
    // The sidebar, the admin overview, the search index and the route table all
    // read this on the same render.
    expect(state.request).toHaveBeenCalledTimes(1);
  });
});
