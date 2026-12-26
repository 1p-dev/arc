/**
 * The audit warns when the owner list names nobody on the channels that are on, holds "*", or holds entries with no
 * channel prefix that therefore name nobody (T-inside-rule, item 21).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { collectOwnerAllowFromFindings } from "./audit-owner-allow-from.js";

// The channel count reads env and WhatsApp auth state on disk (`channels/config-presence.ts`): pin both, so the
// runner's own env and home never add a channel.
const emptyOAuthDir = fs.mkdtempSync(path.join(os.tmpdir(), "owner-audit-oauth-"));
const quietEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PLAYER_ONE_OAUTH_DIR: emptyOAuthDir,
  ...extra,
});
afterAll(() => fs.rmSync(emptyOAuthDir, { recursive: true, force: true }));

const channelOf = (prefix: string) => (["telegram", "discord"].includes(prefix) ? prefix : null);
const ids = (cfg: Record<string, unknown>, enabledChannels: string[], env: NodeJS.ProcessEnv = quietEnv()) =>
  collectOwnerAllowFromFindings({ cfg: cfg as PlayerOneConfig, enabledChannels, channelOf, env }).map((f) => f.checkId);
// A channel block the resolver counts as configured: more than `enabled`.
const TELEGRAM = { botToken: "t" };
const DISCORD = { token: "d" };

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

  it("warns about entries for a channel no owner can write from", () => {
    const cfg = { commands: { ownerAllowFrom: ["telegram:1000001", "irc:someone"] } } as PlayerOneConfig;
    const findings = collectOwnerAllowFromFindings({
      cfg,
      enabledChannels: ["telegram", "irc"],
      channelOf: (prefix) => prefix,
      env: quietEnv(),
    });
    expect(findings.map((f) => f.checkId)).toEqual(["commands.ownerAllowFrom.channelHasNoOwner"]);
    expect(findings[0]?.detail).toContain("irc");
  });

  it("warns about unprefixed entries when more than one messaging channel is configured", () => {
    const cfg = { channels: { telegram: TELEGRAM, discord: DISCORD }, commands: { ownerAllowFrom: ["1000001"] } };
    expect(ids(cfg, ["telegram", "discord"])).toEqual(["commands.ownerAllowFrom.unprefixed"]);
  });

  it("counts a channel configured only by env, as the channel plugins that load do", () => {
    const cfg = { channels: { telegram: TELEGRAM }, commands: { ownerAllowFrom: ["1000001"] } };
    expect(ids(cfg, ["telegram"])).toEqual([]);
    expect(ids(cfg, ["telegram", "discord"], quietEnv({ DISCORD_BOT_TOKEN: "d" }))).toEqual([
      "commands.ownerAllowFrom.unprefixed",
    ]);
  });

  it("does not count a stub block holding only enabled, which loads no channel plugin", () => {
    const cfg = {
      channels: { telegram: TELEGRAM, email: { enabled: true } },
      commands: { ownerAllowFrom: ["1000001"] },
    };
    expect(ids(cfg, ["telegram"])).toEqual([]);
  });

  it("is quiet for prefixed entries, for one channel, and when no messaging channel is on", () => {
    expect(
      ids({ channels: { telegram: TELEGRAM, discord: DISCORD }, commands: { ownerAllowFrom: ["telegram:1000001"] } }, [
        "telegram",
        "discord",
      ]),
    ).toEqual([]);
    expect(ids({ channels: { telegram: TELEGRAM }, commands: { ownerAllowFrom: ["1000001"] } }, ["telegram"])).toEqual(
      [],
    );
    expect(ids({}, [])).toEqual([]);
  });
});
