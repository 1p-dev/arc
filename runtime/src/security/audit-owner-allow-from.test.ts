/**
 * The audit warns when the owner list names nobody on the channels that are on, holds "*", or holds entries with no
 * channel prefix that therefore name nobody (T-inside-rule, item 21).
 */
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { collectOwnerAllowFromFindings } from "./audit-owner-allow-from.js";

const channelOf = (prefix: string) => (["telegram", "discord"].includes(prefix) ? prefix : null);
const ids = (cfg: Record<string, unknown>, enabledChannels: string[]) =>
  collectOwnerAllowFromFindings({ cfg: cfg as PlayerOneConfig, enabledChannels, channelOf }).map((f) => f.checkId);

describe("the owner-list audit", () => {
  it("warns when a messaging channel is on and the owner list is empty", () => {
    expect(ids({ channels: { telegram: {} } }, ["telegram"])).toEqual(["commands.ownerAllowFrom.missing"]);
  });

  it('warns about "*", which names nobody, and counts a list of only "*" as empty', () => {
    expect(ids({ channels: { telegram: {} }, commands: { ownerAllowFrom: ["*"] } }, ["telegram"])).toEqual([
      "commands.ownerAllowFrom.missing",
      "commands.ownerAllowFrom.wildcard",
    ]);
  });

  it("warns about unprefixed entries when more than one messaging channel is configured", () => {
    const cfg = { channels: { telegram: {}, discord: {} }, commands: { ownerAllowFrom: ["1000001"] } };
    expect(ids(cfg, ["telegram", "discord"])).toEqual(["commands.ownerAllowFrom.unprefixed"]);
  });

  it("is quiet for prefixed entries, for one channel, and when no messaging channel is on", () => {
    expect(
      ids({ channels: { telegram: {}, discord: {} }, commands: { ownerAllowFrom: ["telegram:1000001"] } }, [
        "telegram",
        "discord",
      ]),
    ).toEqual([]);
    expect(ids({ channels: { telegram: {} }, commands: { ownerAllowFrom: ["1000001"] } }, ["telegram"])).toEqual([]);
    expect(ids({}, [])).toEqual([]);
  });
});
