import { describe, expect, it } from "vitest";
import { NODE_OBSERVE_COMMANDS } from "../infra/node-commands.js";
import { isNodeCommandAllowed, resolveNodeCommandAllowlist } from "./node-command-policy.js";

// The Easy Rider companion's seeing verbs (screen.displays, screen.capture,
// windows.list, ui.snapshot, ui.verify) are read-only views of the user's own
// screen. A desktop platform may be sent them; whether they run is the
// companion's own gate, which refuses below Observe only and when See the
// screen is not ticked. Phones and unknown platforms never get them.
const DESKTOP = [
  { platform: "win32", deviceFamily: "PC" },
  { platform: "darwin", deviceFamily: "Mac" },
  { platform: "linux", deviceFamily: "" },
] as const;

const NOT_DESKTOP = [
  { platform: "ios 26.0", deviceFamily: "iPhone" },
  { platform: "android 16", deviceFamily: "Android" },
  { platform: "totally-unheard-of", deviceFamily: "" },
] as const;

describe("Easy Rider observe commands", () => {
  it("are allowlisted on desktop platforms when the node declares them", () => {
    for (const node of DESKTOP) {
      const allowlist = resolveNodeCommandAllowlist({}, node);
      for (const command of NODE_OBSERVE_COMMANDS) {
        expect(allowlist.has(command), `${command} on ${node.platform}`).toBe(true);
        expect(
          isNodeCommandAllowed({ command, declaredCommands: [...NODE_OBSERVE_COMMANDS], allowlist }).ok,
          `${command} on ${node.platform}`,
        ).toBe(true);
      }
    }
  });

  it("are still refused when the node has not declared them", () => {
    const allowlist = resolveNodeCommandAllowlist({}, DESKTOP[0]);
    const result = isNodeCommandAllowed({ command: "screen.capture", declaredCommands: ["shell.run"], allowlist });
    expect(result.ok).toBe(false);
  });

  it("never reach phones or unknown platforms", () => {
    for (const node of NOT_DESKTOP) {
      const allowlist = resolveNodeCommandAllowlist({}, node);
      for (const command of NODE_OBSERVE_COMMANDS) {
        expect(allowlist.has(command), `${command} on ${node.platform}`).toBe(false);
      }
    }
  });

  it("screen.record is admitted on desktops, where the companion's mode is the gate", () => {
    const allowlist = resolveNodeCommandAllowlist({}, DESKTOP[0]);
    expect(allowlist.has("screen.record")).toBe(true);
  });
});
