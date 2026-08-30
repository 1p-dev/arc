import { describe, expect, it } from "vitest";
import { isNodeCommandAllowed, resolveNodeCommandAllowlist } from "./node-command-policy.js";

// The canvas verbs a paired node may be sent. The Canvas A2UI removal (operator
// ruling 2026-08-30) takes the three `canvas.a2ui.*` verbs out of the policy:
// the page they pushed into was served by the gateway route that went with the
// bundle, so the gateway stops offering them and a shipped app that still sends
// one gets the policy's ordinary refusal. The canvas HOST verbs stay.
const CANVAS_HOST_VERBS = [
  "canvas.present",
  "canvas.hide",
  "canvas.navigate",
  "canvas.eval",
  "canvas.snapshot",
] as const;

const CANVAS_A2UI_VERBS = [
  "canvas.a2ui.push",
  "canvas.a2ui.pushJSONL",
  "canvas.a2ui.reset",
] as const;

const CANVAS_PLATFORMS = [
  { platform: "ios 26.0", deviceFamily: "iPhone" },
  { platform: "android 16", deviceFamily: "Android" },
  { platform: "darwin", deviceFamily: "Mac" },
  { platform: "totally-unheard-of", deviceFamily: "" },
] as const;

function refusalFor(command: string, allowlist: Set<string>) {
  return isNodeCommandAllowed({
    command,
    // Declared by the node: a shipped app that still implements the verb. The
    // allowlist check runs first, so this is the strongest form of the case.
    declaredCommands: [...CANVAS_HOST_VERBS, ...CANVAS_A2UI_VERBS],
    allowlist,
  });
}

describe("canvas node commands", () => {
  it("offers the canvas host verbs on every canvas-capable platform", () => {
    for (const node of CANVAS_PLATFORMS) {
      const allow = resolveNodeCommandAllowlist({}, node);
      for (const verb of CANVAS_HOST_VERBS) {
        expect([node.platform, verb, allow.has(verb)]).toEqual([node.platform, verb, true]);
      }
    }
  });

  it("offers the A2UI verbs on every canvas-capable platform", () => {
    for (const node of CANVAS_PLATFORMS) {
      const allow = resolveNodeCommandAllowlist({}, node);
      for (const verb of CANVAS_A2UI_VERBS) {
        expect([node.platform, verb, allow.has(verb)]).toEqual([node.platform, verb, true]);
      }
    }
  });

  it("lets a declared canvas verb through, and refuses one nobody offers", () => {
    const allow = resolveNodeCommandAllowlist({}, CANVAS_PLATFORMS[0]);
    expect(refusalFor("canvas.present", allow)).toEqual({ ok: true });
    // The control, and the exact refusal a retired verb will get: not
    // allowlisted, decided before the node's own declaration is consulted.
    expect(refusalFor("canvas.invented", allow)).toEqual({
      ok: false,
      reason: "command not allowlisted",
    });
  });

  it("keeps linux and windows nodes away from every canvas verb", () => {
    for (const platform of ["linux", "windows"]) {
      const allow = resolveNodeCommandAllowlist({}, { platform, deviceFamily: platform });
      for (const verb of [...CANVAS_HOST_VERBS, ...CANVAS_A2UI_VERBS]) {
        expect([platform, verb, allow.has(verb)]).toEqual([platform, verb, false]);
      }
    }
  });
});
