// The disconnect check (T-763d03a052cd) on a sample install: what still names a connection, counted by
// the groups the confirm names, with the bookkeeping that steers nothing left out, and nothing written.

import { afterEach, describe, expect, it } from "vitest";
import { readRoutingTable, setRoutingDbPathForTests } from "../../routing/store.js";
import { checkDisconnect, disconnectCountsLine } from "./retarget.js";
import { AUTO_CHOICE, CHAT_ROUTE, HARNESS_CHAT, LAST_RUN, PINNED, maiShapedInstall } from "./retarget.test-helpers.js";

afterEach(() => {
  setRoutingDbPathForTests(null);
});

describe("checkDisconnect", () => {
  it("counts what still names the connection, by group", async () => {
    const install = await maiShapedInstall();
    const check = await checkDisconnect(install.stores, "1p-provider");

    // One harness agent (coder), one cron job; six manager rules, the list, the default and the harness pool;
    // the config fallback chain plus the media, web search and talk providers.
    // One group per line, so a mismatch names the group.
    expect(check.counts.harnessAgents).toBe(1);
    expect(check.counts.cronJobs).toBe(1);
    expect(
      check.counts.chats,
      check.references
        .filter((r) => r.group === "chats")
        .map((r) => r.where)
        .join(" | "),
    ).toBe(4);
    expect(
      check.counts.routing,
      check.references
        .filter((r) => r.group === "routing")
        .map((r) => r.where)
        .join(" | "),
    ).toBe(9);
    expect(
      check.counts.settings,
      check.references
        .filter((r) => r.group === "settings")
        .map((r) => r.where)
        .join(" | "),
    ).toBe(4);
    expect(check.total).toBe(19);
    expect(check.unread).toEqual([]);
    expect(disconnectCountsLine(check)).toBe(
      "1 harness agent, 1 cron job, 4 chats, 9 routing chains and fallbacks and 4 model settings",
    );

    const chats = check.references.filter((ref) => ref.group === "chats").map((ref) => ref.where);
    for (const key of [CHAT_ROUTE, PINNED, AUTO_CHOICE, HARNESS_CHAT]) {
      expect(chats.some((where) => where.includes(key))).toBe(true);
    }
    // A chat that only last ran on it is history, not something that steers a turn.
    expect(chats.some((where) => where.includes(LAST_RUN))).toBe(false);
  });

  it("leaves out bookkeeping that steers nothing once the connection is gone", async () => {
    const install = await maiShapedInstall();
    const check = await checkDisconnect(install.stores, "1p-provider");
    const places = check.references.map((ref) => ref.where).join("\n");
    expect(places).not.toContain("providerOrder");
    expect(places).not.toContain("kind order");
    expect(places).not.toContain("model switch");
    expect(places).not.toContain("kindSeed");
    expect(places).not.toContain("ignored model");
    expect(places).not.toContain("byProvider");
    expect(places).not.toContain("agents.defaults.models[");
  });

  it("writes nothing", async () => {
    const install = await maiShapedInstall();
    const routingBefore = JSON.stringify(readRoutingTable());
    const configBefore = JSON.stringify(install.config());
    await checkDisconnect(install.stores, "1p-provider");
    expect(JSON.stringify(readRoutingTable())).toBe(routingBefore);
    expect(JSON.stringify(install.config())).toBe(configBefore);
    expect(install.writes).toEqual({ config: 0, sessions: 0 });
  });

  it("finds nothing for a connection nothing names, and a stable fingerprint for the same list", async () => {
    const install = await maiShapedInstall();
    const none = await checkDisconnect(install.stores, "kimi");
    expect(none.total).toBe(0);
    expect(none.references).toEqual([]);

    const first = await checkDisconnect(install.stores, "1p-provider");
    const again = await checkDisconnect(install.stores, "1p-provider");
    expect(again.fingerprint).toBe(first.fingerprint);
  });

  it("changes its fingerprint when what names the connection changes", async () => {
    const install = await maiShapedInstall();
    const before = await checkDisconnect(install.stores, "1p-provider");
    install.changeConfig((config) => {
      (config as { talk?: unknown }).talk = { provider: "anthropic" };
    });
    const after = await checkDisconnect(install.stores, "1p-provider");
    expect(after.counts.settings).toBe(before.counts.settings - 1);
    expect(after.fingerprint).not.toBe(before.fingerprint);
  });

  it("says what it could not read, and still counts the rest", async () => {
    const install = await maiShapedInstall();
    const check = await checkDisconnect({ ...install.stores, routing: async () => null }, "1p-provider");
    expect(check.unread).toEqual(["the routing store cannot be opened"]);
    expect(check.counts.routing).toBe(0);
    expect(check.counts.harnessAgents).toBe(1);
  });
});
