import { describe, expect, it } from "vitest";
import { describeProgram, programNameOf } from "./permissionModes";
import { expandToolListSteps } from "./progress-entries";
import {
  actionProgressLabel,
  friendlyToolName,
  TOOL_LIST_EXPANSIONS,
  toolHintKind,
  toolProgressLabel,
} from "./tool-names";

const PROTO_TOOL_NAMES = [
  "constructor",
  "__proto__",
  "toString",
  "hasOwnProperty",
  "valueOf",
  "oc_constructor",
  "oc_toString",
];

const PROTO_PROGRAMS = [
  "constructor",
  "__proto__",
  "toString",
  "hasOwnProperty",
  "Constructor",
  "./constructor",
  "/usr/bin/constructor",
  "constructor.exe",
];

describe("Object.prototype keys in UI tool-names and permissionModes (T-1213)", () => {
  it("friendlyToolName falls back to a title-cased string without throwing", () => {
    for (const name of PROTO_TOOL_NAMES) {
      const label = friendlyToolName(name);
      expect(typeof label, name).toBe("string");
      expect(label.trim().length, name).toBeGreaterThan(0);
    }
    expect(friendlyToolName("constructor")).toBe("Constructor");
    expect(friendlyToolName("toString")).toBe("ToString");
    expect(friendlyToolName("hasOwnProperty")).toBe("HasOwnProperty");
    expect(friendlyToolName("oc_constructor")).toBe("Constructor");
  });

  it("toolHintKind returns null for prototype keys", () => {
    for (const name of PROTO_TOOL_NAMES) {
      expect(toolHintKind(name), name).toBeNull();
    }
  });

  it("actionProgressLabel and toolProgressLabel return safe strings for prototype keys", () => {
    for (const name of PROTO_TOOL_NAMES) {
      expect(actionProgressLabel(name, { action: "list" }), name).toBeUndefined();
      const label = toolProgressLabel(name);
      expect(typeof label, name).toBe("string");
      expect(label.trim().length, name).toBeGreaterThan(0);
    }
    expect(toolProgressLabel("constructor")).toBe("Constructor");
    expect(toolProgressLabel("toString")).toBe("ToString");
    expect(toolProgressLabel("hasOwnProperty")).toBe("HasOwnProperty");
    expect(toolProgressLabel("oc_constructor")).toBe("Constructor");
  });

  it("TOOL_LIST_EXPANSIONS and expandToolListSteps handle prototype keys without throwing or returning functions", () => {
    for (const name of PROTO_TOOL_NAMES) {
      const itemLabel = TOOL_LIST_EXPANSIONS.tools_load.item(name);
      expect(typeof itemLabel, name).toBe("string");
      expect(itemLabel.trim().length, name).toBeGreaterThan(0);
      expect(() => expandToolListSteps(name, { tools: ["read"] }), name).not.toThrow();
      expect(expandToolListSteps(name, { tools: ["read"] }), name).toEqual([]);
    }
  });

  it("describeProgram falls back to the plain program name string for prototype keys", () => {
    for (const prog of PROTO_PROGRAMS) {
      const desc = describeProgram(prog);
      const expectedName = programNameOf(prog);
      expect(typeof desc.label, prog).toBe("string");
      expect(desc, prog).toEqual({ name: expectedName, label: expectedName, icon: "SquareTerminal" });
    }
  });
});

describe("the chat picture tool on the progress line", () => {
  it("says what it does, whatever kind of picture it sets", () => {
    expect(toolProgressLabel("chat_picture", { kind: "icon", value: "lucide:zap" })).toBe("Changing the chat's picture");
    expect(toolProgressLabel("chat_picture", { kind: "initials" })).toBe("Changing the chat's picture");
  });
});

describe("the card tools on the progress line", () => {
  it("say what they do in plain words, never the raw name (Roll 159: an entry's line read \"Ui show\")", () => {
    expect(toolProgressLabel("ui_show", { spec: { type: "table" } })).toBe("Showing a card");
    expect(toolProgressLabel("ui_update", { cardId: "card-1" })).toBe("Updating the card");
    expect(friendlyToolName("ui_show")).toBe("Show Card");
    expect(friendlyToolName("ui_update")).toBe("Update Card");
  });
});
