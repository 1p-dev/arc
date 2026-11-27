import { describe, expect, it } from "vitest";
import type { HarnessComputerFacts } from "../../../agents/harness-permissions/computer.js";
import type { MachineRecord } from "../../../machines/types.js";
import { placeFor } from "./place-for.js";

const MACHINES: Record<string, MachineRecord> = {
  "runner-host": { name: "runner-host", kind: "sidekick", nodeId: "node-7", setup: [], notes: "" },
  "this-box": { name: "this-box", kind: "local", setup: [], notes: "" },
};

const readMachine = (name: string) => MACHINES[name];

const row = (machine: string | null) => ({ agentId: "robin", harness: "antigravity" as const, machine });

const facts =
  (platform: string, extra: Partial<HarnessComputerFacts> = {}) =>
  (): HarnessComputerFacts => ({ connected: true, platform, relay: true, ...extra });

describe("placeFor", () => {
  it("picks the gateway for an agent whose row names no machine", () => {
    expect(placeFor({ row: row(null), readMachine })).toEqual({
      ok: true,
      ref: { kind: "gateway" },
      implementation: "gateway",
    });
  });

  it("picks the Sidekick POSIX place for a paired computer, its kind unlooked at without facts", () => {
    expect(placeFor({ row: row("runner-host"), readMachine })).toEqual({
      ok: true,
      ref: { kind: "sidekick", name: "runner-host", nodeId: "node-7" },
      implementation: "sidekick-posix",
    });
  });

  // Sidekick reports a WSL node as Linux.
  it.each(["linux", "Linux 6.18.58.1-microsoft-standard-WSL2", "darwin", "macOS 15.1"])(
    "picks the Sidekick POSIX place for a %s computer",
    (platform) => {
      expect(placeFor({ row: row("runner-host"), readMachine, facts: facts(platform) })).toMatchObject({
        ok: true,
        implementation: "sidekick-posix",
      });
    },
  );

  it("refuses Windows with the session check's sentence", () => {
    expect(
      placeFor({ row: row("runner-host"), readMachine, facts: facts("win32", { displayName: "host.example.com" }) }),
    ).toEqual({
      ok: false,
      error:
        "Antigravity CLI cannot start on host.example.com yet: on Windows its adapter starts through cmd.exe, which Sidekick never runs a harness through. Choose a Linux or macOS computer, or this installation, for robin.",
    });
  });

  it("leaves a computer that is not connected to the session's own check", () => {
    expect(
      placeFor({ row: row("runner-host"), readMachine, facts: () => ({ connected: false, platform: "windows" }) }),
    ).toMatchObject({ ok: true, implementation: "sidekick-posix" });
  });

  it.each(["this-box", "gone"])("refuses %s, which is no paired computer, as the start target did", (machine) => {
    expect(placeFor({ row: row(machine), readMachine })).toEqual({
      ok: false,
      error: `robin runs Antigravity CLI on ${machine}, which is no longer a computer paired through Sidekick in the machines list. The operator can choose another, or this installation, on the agent's page. Nothing was started.`,
    });
  });
});
