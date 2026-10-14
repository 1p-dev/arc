import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { changesReservedEngramAgent } from "./reserved-agent-policy.js";

const entry = {
  id: "engram",
  name: "Engram",
  workspace: "/state/workspaces/engram",
  skills: [],
};

function config(agent = entry): PlayerOneConfig {
  return { agents: { list: [agent] } } as PlayerOneConfig;
}

describe("reserved Engram config policy", () => {
  it("blocks edits and deletion in legacy array-only mode", () => {
    expect(
      changesReservedEngramAgent({
        currentSource: config(),
        next: config({ ...entry, name: "Replacement" }),
        mode: "off",
      }),
    ).toBe(true);
    expect(
      changesReservedEngramAgent({
        currentSource: config(),
        next: {},
        mode: "off",
      }),
    ).toBe(true);
  });

  it("allows an unchanged entry and changes outside agents.list", () => {
    expect(
      changesReservedEngramAgent({
        currentSource: config(),
        next: { ...config(), messages: { responsePrefix: "test" } },
        mode: "off",
      }),
    ).toBe(false);
  });

  it("allows files-only omission but blocks a changed mirror entry", () => {
    const runtime = config();
    expect(
      changesReservedEngramAgent({
        currentSource: {},
        currentRuntime: runtime,
        next: {},
        mode: "only",
      }),
    ).toBe(false);
    expect(
      changesReservedEngramAgent({
        currentSource: {},
        currentRuntime: runtime,
        next: config({ ...entry, model: "provider/legacy-pin" } as typeof entry),
        mode: "only",
      }),
    ).toBe(true);
  });

  it("rejects adding or retargeting a top-level channel binding to Engram", () => {
    const mainBinding = { agentId: "main", match: { channel: "telegram" } };
    expect(
      changesReservedEngramAgent({
        currentSource: { ...config(), bindings: [mainBinding] },
        next: {
          ...config(),
          bindings: [{ ...mainBinding, agentId: "engram" }],
        },
        mode: "off",
      }),
    ).toBe(true);
    expect(
      changesReservedEngramAgent({
        currentSource: config(),
        next: {
          ...config(),
          bindings: [{ agentId: "engram", match: { channel: "discord" } }],
        },
        mode: "off",
      }),
    ).toBe(true);
  });
});
