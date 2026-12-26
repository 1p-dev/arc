import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { selectAuthProfile } from "../auth-profiles/select.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "./pools-store.js";
import { routeAccounts } from "./route-accounts.js";
import type { ResolvedRoute } from "./router.js";
import { setRoutingDbPathForTests } from "./store.js";

const account = (provider: string) => ({ type: "api_key" as const, provider, key: "test" }); // secret-scan-ok -- inert test fixture
const store: AuthProfileStore = {
  version: 1,
  profiles: {
    "anthropic:a": account("anthropic"),
    "anthropic:b": account("anthropic"),
    "anthropic:c": account("anthropic"),
    "anthropic:outside": account("anthropic"),
    "openai:x": account("openai"),
    "google-antigravity:a": account("google-antigravity"),
    "google-antigravity:b": account("google-antigravity"),
  },
};
const route = (provider: string, primaryProfileId: string | undefined, fallbacks: string[]) =>
  ({
    source: "default",
    primary: { provider, model: "asked" },
    fallbacks,
    ...(primaryProfileId ? { primaryProfileId } : {}),
  }) as unknown as ResolvedRoute;

describe("routeAccounts", () => {
  let dir = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "route-accounts-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const pool = (placement?: "spread" | "reserve") =>
    writeAccountPool({
      ...(placement ? { placement } : {}),
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: [
        "anthropic:c",
        "openai:x",
        "anthropic:b",
        "anthropic:a",
        "google-antigravity:b",
        "google-antigravity:a",
      ],
      strategy: { kind: "inherit" },
    });

  it("says nothing when the route names no account", () => {
    pool();
    expect(routeAccounts({ cfg: {}, store, route: route("anthropic", undefined, []) })).toBeUndefined();
  });

  it("puts the named account before the pool's others of its provider, then the next model", () => {
    pool();
    expect(
      routeAccounts({ cfg: {}, store, route: route("anthropic", "anthropic:a", ["anthropic/asked", "openai/next"]) }),
    ).toEqual({
      order: ["anthropic:a", "anthropic:c", "anthropic:b"],
      inOrder: true,
      next: ["openai/next"],
    });
  });

  const listed = [
    "openai/next@openai:x",
    "anthropic/asked@anthropic:b",
    "anthropic/other@anthropic:b",
    "anthropic/asked@anthropic:outside",
  ];

  it("asks the accounts the list names for the model first, each once, and leaves other entries as written", () => {
    pool();
    expect(routeAccounts({ cfg: {}, store, route: route("anthropic", "anthropic:a", listed) })).toEqual({
      order: ["anthropic:a", "anthropic:b", "anthropic:c"],
      inOrder: true,
      next: ["openai/next@openai:x", "anthropic/other@anthropic:b"],
    });
  });

  it("puts the chat's own account before all of them", () => {
    pool();
    expect(
      routeAccounts({ cfg: {}, store, route: route("anthropic", "anthropic:a", listed), own: "anthropic:c" })?.order,
    ).toEqual(["anthropic:c", "anthropic:a", "anthropic:b"]);
  });

  it("leaves out the pool's accounts that are only when picked, unless the list or the chat names them", () => {
    pool();
    const kept = { ...store, accountPlace: { "anthropic:b": "not_routable", "anthropic:c": "not_routable" } } as const;
    const order = (fallbacks: string[], own?: string) =>
      routeAccounts({
        cfg: {},
        store: kept,
        route: route("anthropic", "anthropic:a", fallbacks),
        ...(own ? { own } : {}),
      });
    // An entry for the same model that names no account is no way in for them either.
    expect(order(["anthropic/asked", "openai/next"])).toEqual({
      order: ["anthropic:a"],
      inOrder: true,
      next: ["openai/next"],
    });
    expect(order(["anthropic/asked@anthropic:b"])?.order).toEqual(["anthropic:a", "anthropic:b"]);
    expect(order([], "anthropic:c")?.order).toEqual(["anthropic:c", "anthropic:a"]);
  });

  it("leaves out an own account that isn't in the pool any more", () => {
    pool();
    expect(
      routeAccounts({ cfg: {}, store, route: route("anthropic", "anthropic:a", listed), own: "anthropic:outside" })
        ?.order,
    ).toEqual(["anthropic:a", "anthropic:b", "anthropic:c"]);
  });

  it("keeps the account the list names first when the chat's own goes before it and the list is read as written", () => {
    const written = ["anthropic/asked@anthropic:b", "openai/next"];
    const own = { route: route("anthropic", "anthropic:a", written), own: "anthropic:b" };
    // No pools.
    expect(routeAccounts({ cfg: {}, store, ...own })).toEqual({
      order: ["anthropic:b"],
      inOrder: false,
      next: ["anthropic/asked@anthropic:a", ...written],
    });
    // No switching between accounts.
    pool();
    expect(
      routeAccounts({
        cfg: {},
        store,
        route: route("google-antigravity", "google-antigravity:a", [
          "google-antigravity/asked@google-antigravity:b",
          "openai/next",
        ]),
        own: "google-antigravity:b",
      }),
    ).toEqual({
      order: ["google-antigravity:b"],
      inOrder: false,
      next: [
        "google-antigravity/asked@google-antigravity:a",
        "google-antigravity/asked@google-antigravity:b",
        "openai/next",
      ],
    });
  });

  it("reads a job's own fallbacks in place of the route's", () => {
    pool();
    expect(
      routeAccounts({
        cfg: {},
        store,
        route: route("anthropic", "anthropic:a", ["openai/next"]),
        fallbacks: ["anthropic/asked@anthropic:b", "anthropic/asked", "openai/saved"],
      }),
    ).toEqual({ order: ["anthropic:a", "anthropic:b", "anthropic:c"], inOrder: true, next: ["openai/saved"] });
  });

  describe("an account the owner keeps back", () => {
    const named = route("anthropic", "anthropic:a", []);
    const held = (strategy?: "spread" | "fill" | "reserve", reserve = "anthropic:c") => ({
      auth: { placement: { ...(strategy ? { strategy } : {}), reserve } },
    });

    it("comes after the pool's others, whatever its place in the pool", () => {
      pool();
      const order = (cfg: PlayerOneConfig) => routeAccounts({ cfg, store, route: named })?.order;
      expect(order(held("reserve"))).toEqual(["anthropic:a", "anthropic:b", "anthropic:c"]);
      // An account of another provider, or of no pool, changes nothing and is never added.
      for (const other of ["openai:x", "anthropic:outside"]) {
        expect(order(held("reserve", other))).toEqual(["anthropic:a", "anthropic:c", "anthropic:b"]);
      }
      for (const cfg of [{}, held(), held("spread"), held("fill")]) {
        expect(order(cfg)).toEqual(["anthropic:a", "anthropic:c", "anthropic:b"]);
      }
    });

    it("follows the pool's own placement before the install's", () => {
      pool("reserve");
      expect(routeAccounts({ cfg: held("spread"), store, route: named })?.order.at(-1)).toBe("anthropic:c");
      pool("spread");
      expect(routeAccounts({ cfg: held("reserve"), store, route: named })?.order.at(-1)).toBe("anthropic:b");
    });

    it("keeps its place where the route or the chat names it", () => {
      pool();
      const cfg = held("reserve", "anthropic:b");
      const order = (more: Partial<Parameters<typeof routeAccounts>[0]>) =>
        routeAccounts({ cfg, store, route: named, ...more })?.order;
      expect(order({ route: route("anthropic", "anthropic:b", []) })?.[0]).toBe("anthropic:b");
      expect(order({ own: "anthropic:b" })?.[0]).toBe("anthropic:b");
      expect(order({ route: route("anthropic", "anthropic:a", ["anthropic/asked@anthropic:b"]) })).toEqual([
        "anthropic:a",
        "anthropic:b",
        "anthropic:c",
      ]);
    });
  });

  it("stays on the account where the provider allows no switching", () => {
    pool();
    expect(
      routeAccounts({ cfg: {}, store, route: route("google-antigravity", "google-antigravity:a", ["openai/next"]) }),
    ).toEqual({ order: ["google-antigravity:a"], inOrder: false, next: ["openai/next"] });
  });

  it("reads the list as it is written where there are no pools", () => {
    const fallbacks = ["anthropic/asked@anthropic:b", "openai/next"];
    expect(routeAccounts({ cfg: {}, store, route: route("anthropic", "anthropic:a", fallbacks) })).toEqual({
      order: ["anthropic:a"],
      inOrder: false,
      next: fallbacks,
    });
  });

  it("is the order the accounts are asked in, whatever the pool's order and whoever rests", () => {
    pool();
    const accounts = routeAccounts({ cfg: {}, store, route: route("anthropic", "anthropic:a", listed) })!;
    const pick = (exclude: string[] = []) =>
      selectAuthProfile({
        cfg: {},
        store,
        provider: "anthropic",
        modelId: "asked",
        allowedProfiles: accounts.order,
        allowedInOrder: true,
        preferredProfile: "anthropic:a",
        routableFor: "chat",
        exclude: new Set(exclude),
        // The placer would send it elsewhere.
        chooseMove: () => "anthropic:c",
      }).profileId;
    expect([pick(), pick(["anthropic:a"]), pick(["anthropic:a", "anthropic:b"])]).toEqual([
      "anthropic:a",
      "anthropic:b",
      "anthropic:c",
    ]);
  });
});
