import { describe, expect, it, vi } from "vitest";
import { toBrowserErrorResponse } from "../errors.js";
import { registerBrowserTabRoutes } from "./tabs.js";
import { createBrowserRouteApp, createBrowserRouteResponse } from "./test-helpers.js";

const TABS = [
  { targetId: "T0", title: "", url: "https://alpha.example/", type: "page" },
  { targetId: "T1", title: "", url: "https://beta.example/", type: "page" },
];

function tabActionRoute(tabs: typeof TABS) {
  const { app, postHandlers } = createBrowserRouteApp();
  const closeTab = vi.fn(async () => {});
  const focusTab = vi.fn(async () => {});
  registerBrowserTabRoutes(app, {
    forProfile: () => ({ listTabs: async () => tabs, closeTab, focusTab }),
    mapTabError: toBrowserErrorResponse,
  } as never);
  const handler = postHandlers.get("/tabs/action");
  if (!handler) {
    throw new Error("test: /tabs/action is not registered");
  }
  const call = async (body: Record<string, unknown>) => {
    const response = createBrowserRouteResponse();
    await handler({ params: {}, query: {}, body }, response.res);
    return response;
  };
  return { call, closeTab, focusTab };
}

describe("tab actions by index name the open tabs when the index is not one", () => {
  it("select", async () => {
    const { call, focusTab } = tabActionRoute(TABS);

    const response = await call({ action: "select", index: 5 });

    expect(response.statusCode).toBe(404);
    expect(response.body).toEqual({
      error:
        "tab not found: there is no tab at index 5 (indexes run from 0 to 1). Open tabs: T0 https://alpha.example/; T1 https://beta.example/.",
    });
    expect(focusTab).not.toHaveBeenCalled();
  });

  it("close", async () => {
    const { call, closeTab } = tabActionRoute(TABS);

    const response = await call({ action: "close", index: 2 });

    expect(response.statusCode).toBe(404);
    expect((response.body as { error: string }).error).toMatch(
      /^tab not found: there is no tab at index 2 \(indexes run from 0 to 1\)\. Open tabs: T0 /,
    );
    expect(closeTab).not.toHaveBeenCalled();
  });

  it("close with no index and nothing open", async () => {
    const { call } = tabActionRoute([]);

    const response = await call({ action: "close" });

    expect(response.statusCode).toBe(404);
    expect(response.body).toEqual({ error: "tab not found: there is no tab to use. Open tabs: none." });
  });

  it("still acts on an index that is open", async () => {
    const { call, focusTab } = tabActionRoute(TABS);

    const response = await call({ action: "select", index: 1 });

    expect(response.body).toEqual({ ok: true, targetId: "T1" });
    expect(focusTab).toHaveBeenCalledWith("T1");
  });
});
