import { afterEach, describe, expect, it } from "vitest";
import type { ActiveContactMode, ContactNotificationMode } from "@/gateway/notificationsApi";
import { LAST_DAY_MODE_KEY, modeSwitchModel, readRememberedDayMode, rememberDayMode } from "./inbox-mode";

function mode(id: string, name: string, builtIn = false): ContactNotificationMode {
  return { id, contactId: "me", name, builtIn, routing: {} as ContactNotificationMode["routing"], instructions: "", createdAt: "", updatedAt: "" };
}
function active(modeId: string | null, modeName: string, previousModeId?: string): ActiveContactMode {
  return { contactId: "me", modeId, modeName, setBy: { kind: "operator" }, setAt: "", ...(previousModeId ? { previousModeId } : {}) };
}

// An install like mai's: the built-ins plus a custom day mode named "Desk".
const MODES = [
  mode("current", "Current", true),
  mode("work", "Work", true),
  mode("home", "Home", true),
  mode("travelling", "Travelling", true),
  mode("sleep", "Sleep", true),
  mode("mode_desk", "Desk"),
];

afterEach(() => localStorage.clear());

describe("the Inbox's two-way mode switch", () => {
  it("reads Desk | Sleep with Desk on when the operator's custom Desk mode is active", () => {
    const model = modeSwitchModel({ active: active("mode_desk", "Desk"), modes: MODES });
    expect(model.day).toEqual({ modeId: "mode_desk", label: "Desk" });
    expect(model.sleep).toEqual({ modeId: "sleep", label: "Sleep" });
    expect(model.selected).toBe("day");
    expect(model.others.map((o) => o.label)).toEqual(["Current", "Work", "Home", "Travelling"]);
  });

  it("keeps the mode Sleep was switched from as the day segment while Sleep is on", () => {
    const model = modeSwitchModel({ active: active("sleep", "Sleep", "mode_desk"), modes: MODES });
    expect(model.day.label).toBe("Desk");
    expect(model.selected).toBe("sleep");
  });

  it("falls back to the last day mode this browser saw, then to Current", () => {
    expect(modeSwitchModel({ active: active("sleep", "Sleep"), modes: MODES, rememberedDayModeId: "work" }).day.label).toBe("Work");
    expect(modeSwitchModel({ active: active("sleep", "Sleep"), modes: MODES }).day).toEqual({ modeId: "current", label: "Current" });
    // A remembered mode that no longer exists is ignored.
    expect(modeSwitchModel({ active: active("sleep", "Sleep"), modes: MODES, rememberedDayModeId: "gone" }).day.modeId).toBe("current");
  });

  it("never misreports: any other active mode is the day segment, named and selected", () => {
    const model = modeSwitchModel({ active: active("travelling", "Travelling"), modes: MODES });
    expect(model.day).toEqual({ modeId: "travelling", label: "Travelling" });
    expect(model.selected).toBe("day");
  });

  it("hard-codes no names: a customer's own Sleep name is used", () => {
    const renamed = MODES.map((m) => (m.id === "sleep" ? { ...m, name: "Night" } : m));
    expect(modeSwitchModel({ active: null, modes: renamed }).sleep.label).toBe("Night");
  });

  it("remembers only non-Sleep modes", () => {
    rememberDayMode("sleep");
    expect(readRememberedDayMode()).toBeNull();
    rememberDayMode("mode_desk");
    expect(localStorage.getItem(LAST_DAY_MODE_KEY)).toBe("mode_desk");
  });
});
