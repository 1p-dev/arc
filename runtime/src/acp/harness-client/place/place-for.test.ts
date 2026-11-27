import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkHarnessComputer, type HarnessComputerFacts } from "../../../agents/harness-permissions/index.js";
import { harnessDefinition } from "../../../canon/harnesses/index.js";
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

  it("names a Windows computer's place, and the session check gates bridged harnesses on the Windows relay", () => {
    expect(
      placeFor({ row: row("runner-host"), readMachine, facts: facts("win32", { displayName: "host.example.com" }) }),
    ).toMatchObject({ ok: true, implementation: "sidekick-windows" });
    expect(
      checkHarnessComputer({
        definition: harnessDefinition("antigravity"),
        computer: { name: "runner-host", nodeId: "node-build", reach: "computer" },
        facts: {
          connected: true,
          platform: "win32",
          displayName: "host.example.com",
          relay: false,
          sidekickVersion: "1.2.0",
        },
        agentId: "robin",
      }),
    ).toEqual({
      ok: false,
      error:
        "Antigravity CLI needs a Sidekick with the Windows relay, newer than 1.2.0, on host.example.com. Update Sidekick on host.example.com, then send again.",
    });
    expect(
      checkHarnessComputer({
        definition: harnessDefinition("antigravity"),
        computer: { name: "runner-host", nodeId: "node-build", reach: "computer" },
        facts: { connected: true, platform: "win32", displayName: "host.example.com", relay: true },
        agentId: "robin",
      }),
    ).toEqual({ ok: true, reach: "computer" });
  });

  it("takes no value from the harness-permissions index, so its graph stays out of the start target's", () => {
    const source = readFileSync(new URL("./place-for.ts", import.meta.url), "utf8");
    const fromIndex = [
      ...source.matchAll(/^import\s+(type\s+)?\{[^}]*\}\s+from\s+"[^"]*harness-permissions\/index\.js";/gmu),
    ];
    expect(fromIndex.length).toBeGreaterThan(0);
    expect(fromIndex.every((match) => match[1] !== undefined)).toBe(true);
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
