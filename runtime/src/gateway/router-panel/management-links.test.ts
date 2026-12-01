import { describe, expect, it } from "vitest";
import type { ProviderRecord } from "../../agents/providers/store.js";
import { withRouterManagementLinks } from "../server-methods/providers.js";
import { routerManagementLinks } from "./config.js";

// Router plan B-6 (Frank, 1 Dec 00:14-00:15): the CLIProxyAPI entry on Accounts links to the router's own
// Management Center and its priority list, built from the stored address's router root (the address without its
// `/v1`), never hard-coded, never with a key, and failing closed on a path segment Accounts would mask.

describe("routerManagementLinks", () => {
  it("drops the stored /v1 and links the router root's own panel", () => {
    expect(routerManagementLinks("https://providers.1p.dev/v1")).toEqual({
      management: "https://providers.1p.dev/management.html",
      priorityList: "https://providers.1p.dev/management.html#/routing",
    });
  });

  it("keeps a reverse-proxy path prefix, with or without a trailing slash", () => {
    const expected = {
      management: "https://host.example.test/cpa/management.html",
      priorityList: "https://host.example.test/cpa/management.html#/routing",
    };
    expect(routerManagementLinks("https://host.example.test/cpa/v1")).toEqual(expected);
    expect(routerManagementLinks("https://host.example.test/cpa/v1/")).toEqual(expected);
    expect(routerManagementLinks("https://host.example.test/cpa/")).toEqual(expected);
  });

  it("keeps a port and plain http for a router on the local network", () => {
    expect(routerManagementLinks("http://127.0.0.1:8317/v1")?.management).toBe("http://127.0.0.1:8317/management.html");
  });

  it.each([
    ["a path segment that could be a token", "https://host.example.test/k9f8a7c6e5d4b3a2/v1"],
    ["an encoded segment", "https://host.example.test/a%20b/v1"],
    ["user info", "https://user:pass@host.example.test/v1"], // secret-scan-ok: a refused fake address
    ["a query", "https://host.example.test/v1?key=abc"],
    ["a fragment", "https://host.example.test/v1#x"],
    ["another scheme", "ftp://host.example.test/v1"],
    ["no address", undefined],
    ["an empty address", "   "],
    ["junk", "not a url"],
  ])("gives no links for %s", (_label, address) => {
    expect(routerManagementLinks(address)).toBeUndefined();
  });
});

function row(overrides: Partial<ProviderRecord>): ProviderRecord {
  return {
    id: "cliproxy",
    type: "cliproxy",
    baseUrl: "https://providers.1p.dev/v1",
    api: "openai-completions",
    enabled: true,
    discovery: true,
    position: 0,
    updatedAt: 0,
    updatedBy: "operator",
    ...overrides,
  } as ProviderRecord;
}

describe("providers.list rows", () => {
  it("carry the links on a CLIProxyAPI router, a named instance included, and nothing else", () => {
    expect(withRouterManagementLinks(row({})).managementLinks?.management).toBe(
      "https://providers.1p.dev/management.html",
    );
    expect(withRouterManagementLinks(row({ id: "cliproxy-2" })).managementLinks?.priorityList).toBe(
      "https://providers.1p.dev/management.html#/routing",
    );
    const listed = withRouterManagementLinks(row({}));
    expect(Object.keys(listed)).not.toContain("accounts");
    expect(Object.keys(listed)).not.toContain("upstreams");
    expect(withRouterManagementLinks(row({ id: "openai", type: "openai" }))).not.toHaveProperty("managementLinks");
    expect(withRouterManagementLinks(row({ baseUrl: undefined }))).not.toHaveProperty("managementLinks");
  });
});
