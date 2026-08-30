import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveToolDisplay } from "./tool-display.js";

// The shared tool-display map is the only file the Swift/Kotlin app tree ever
// shared with the gateway. The Canvas A2UI removal deletes `easyclaw/apps/`, so
// the map moves beside its override sibling in this directory. These pins say
// its BYTES and every display it resolves are identical on both sides of that
// move: the path literal below is the one line the move is allowed to change.
const SHARED_TOOL_DISPLAY_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../apps/shared/OpenClawKit/Sources/OpenClawKit/Resources/tool-display.json",
);

// sha256 of the file's bytes, recorded 2026-08-30 before the move.
const SHARED_TOOL_DISPLAY_SHA256 =
  "6b5610d766581dbf7a4137ca9b7393c0fd03917131c19ed47f004d0ce1993662";

type DisplaySpec = {
  label?: string;
  title?: string;
  emoji?: string;
  detailKeys?: string[];
  actions?: Record<string, DisplaySpec>;
};

function readSharedMap(): { version?: number; fallback?: DisplaySpec; tools: Record<string, DisplaySpec> } {
  const parsed = JSON.parse(fs.readFileSync(SHARED_TOOL_DISPLAY_PATH, "utf8")) as {
    version?: number;
    fallback?: DisplaySpec;
    tools?: Record<string, DisplaySpec>;
  };
  return { version: parsed.version, fallback: parsed.fallback, tools: parsed.tools ?? {} };
}

// Every (tool, action) pair the shared map defines, resolved through the real
// merge with the gateway's overrides and serialised in a stable order.
function renderResolvedSurface(): string {
  const { tools } = readSharedMap();
  const lines: string[] = [];
  const render = (name: string, args: Record<string, unknown> | undefined) => {
    const display = resolveToolDisplay({ name, args });
    lines.push(
      JSON.stringify({
        name,
        args: args ?? null,
        emoji: display.emoji,
        title: display.title,
        label: display.label,
        verb: display.verb ?? null,
        detail: display.detail ?? null,
      }),
    );
  };
  for (const toolName of Object.keys(tools).toSorted()) {
    render(toolName, undefined);
    const actions = tools[toolName]?.actions ?? {};
    for (const action of Object.keys(actions).toSorted()) {
      render(toolName, { action });
    }
  }
  render("a-tool-the-map-does-not-know", undefined);
  return lines.join("\n");
}

// sha256 of renderResolvedSurface(), recorded 2026-08-30 before the move.
const RESOLVED_SURFACE_SHA256 =
  "c3ccbeecd9c1ac174e3dbed2c4dd27d4b6d6fa27c37cb725d9c8a88d9d1730fd";

describe("shared tool-display map", () => {
  it("is byte-identical to the map recorded before the apps/ removal", () => {
    const bytes = fs.readFileSync(SHARED_TOOL_DISPLAY_PATH);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(SHARED_TOOL_DISPLAY_SHA256);
  });

  it("declares the same 13 tools with the same shape", () => {
    const { version, fallback, tools } = readSharedMap();
    expect(version).toBe(1);
    expect(fallback?.emoji).toBe("\u{1F9E9}");
    expect(Object.keys(tools).toSorted()).toEqual([
      "attach",
      "bash",
      "browser",
      "canvas",
      "cron",
      "discord",
      "edit",
      "gateway",
      "nodes",
      "process",
      "read",
      "whatsapp_login",
      "write",
    ]);
  });

  it("resolves every tool and action to the same display", () => {
    expect(createHash("sha256").update(renderResolvedSurface(), "utf8").digest("hex")).toBe(
      RESOLVED_SURFACE_SHA256,
    );
  });

  it("keeps the canvas rows the phone apps read, a2ui_push included", () => {
    // The canvas AGENT TOOL was removed long before this lane; these rows are
    // the node-app display strings for the `nodes` canvas commands and stay.
    // The action's own label surfaces as the VERB; `label` stays the tool's.
    expect(resolveToolDisplay({ name: "canvas", args: { action: "a2ui_push" } })).toMatchObject({
      verb: "A2UI push",
      label: "Canvas",
      title: "Canvas",
      emoji: "\u{1F5BC}\u{FE0F}",
    });
    expect(resolveToolDisplay({ name: "canvas", args: { action: "present" } })).toMatchObject({
      verb: "present",
    });
  });

  it("still merges the gateway's own overrides over the shared map", () => {
    // A control: the pin above would pass on an empty shared map if the merge
    // were broken, so prove an override-only tool and a shared-only tool both
    // resolve.
    expect(resolveToolDisplay({ name: "exec" }).title).toBe("Exec");
    expect(resolveToolDisplay({ name: "bash" }).title).toBe("Bash");
  });
});
