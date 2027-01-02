import { afterEach, describe, expect, it } from "vitest";
import type { ActiveContactMode, ContactNotificationMode, ModeRoutingTable } from "@/gateway/notificationsApi";
import {
  AWAY_MODE_DESCRIPTION,
  LAST_DAY_MODE_KEY,
  SLEEP_MODE_DESCRIPTION,
  generalModeDescription,
  modeSwitchModel,
  readRememberedDayMode,
  rememberDayMode,
} from "./inbox-mode";

function routing(urgent: string[], normal: string[], low: string[]): ModeRoutingTable {
  return {
    urgent: { channels: urgent, strategy: "all-at-once" },
    normal: { channels: normal, strategy: "all-at-once" },
    low: { channels: low, strategy: "all-at-once" },
  };
}

const STOCK_SLEEP_ROUTING = routing(["push", "telegram"], [], []);
const STOCK_AWAY_ROUTING = routing(["push", "telegram", "in-app"], ["push", "in-app"], ["in-app"]);

function mode(id: string, name: string, builtIn = false, customRouting?: ModeRoutingTable): ContactNotificationMode {
  return {
    id,
    contactId: "me",
    name,
    builtIn,
    routing: customRouting ?? (id === "sleep" ? STOCK_SLEEP_ROUTING : id === "away" ? STOCK_AWAY_ROUTING : ({} as ModeRoutingTable)),
    instructions: "",
    createdAt: "",
    updatedAt: "",
  };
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

const MODES_WITH_AWAY = [
  mode("current", "Current", true),
  mode("work", "Work", true),
  mode("home", "Home", true),
  mode("travelling", "Travelling", true),
  mode("away", "Away", true),
  mode("sleep", "Sleep", true),
  mode("mode_desk", "Desk"),
];

const MODES_WITH_CUSTOM_AWAY = [
  ...MODES,
  mode("mode_custom_away", "Away", false),
];

afterEach(() => localStorage.clear());

describe("the Inbox's mode switch", () => {
  it("reads Desk | Sleep with Desk on when no Away mode exists", () => {
    const model = modeSwitchModel({ active: active("mode_desk", "Desk"), modes: MODES });
    expect(model.day).toEqual({ modeId: "mode_desk", label: "Desk", description: generalModeDescription("Desk") });
    expect(model.away).toBeNull();
    expect(model.sleep).toEqual({ modeId: "sleep", label: "Sleep", description: SLEEP_MODE_DESCRIPTION });
    expect(model.selected).toBe("day");
    expect(model.others.map((o) => o.label)).toEqual(["Current", "Work", "Home", "Travelling"]);
  });

  it("reads Desk | Away | Sleep when built-in Away exists and omits Away from others", () => {
    const model = modeSwitchModel({ active: active("mode_desk", "Desk"), modes: MODES_WITH_AWAY });
    expect(model.day).toEqual({ modeId: "mode_desk", label: "Desk", description: generalModeDescription("Desk") });
    expect(model.away).toEqual({ modeId: "away", label: "Away", description: AWAY_MODE_DESCRIPTION });
    expect(model.sleep).toEqual({ modeId: "sleep", label: "Sleep", description: SLEEP_MODE_DESCRIPTION });
    expect(model.selected).toBe("day");
    expect(model.others.map((o) => o.label)).toEqual(["Current", "Work", "Home", "Travelling"]);
  });

  it("keeps the day mode while Away is on, from previousModeId or browser memory", () => {
    const fromPrevious = modeSwitchModel({
      active: active("away", "Away", "mode_desk"),
      modes: MODES_WITH_AWAY,
    });
    expect(fromPrevious.day).toEqual({ modeId: "mode_desk", label: "Desk", description: generalModeDescription("Desk") });
    expect(fromPrevious.selected).toBe("away");

    const fromRemembered = modeSwitchModel({
      active: active("away", "Away"),
      modes: MODES_WITH_AWAY,
      rememberedDayModeId: "mode_desk",
    });
    expect(fromRemembered.day).toEqual({ modeId: "mode_desk", label: "Desk", description: generalModeDescription("Desk") });
    expect(fromRemembered.selected).toBe("away");
  });

  it("never makes Away the day mode when moving between Away and Sleep", () => {
    // Switching Away -> Sleep carries previousModeId = "away": must still show Desk, not Away.
    const sleepAfterAway = modeSwitchModel({
      active: active("sleep", "Sleep", "away"),
      modes: MODES_WITH_AWAY,
      rememberedDayModeId: "mode_desk",
    });
    expect(sleepAfterAway.day).toEqual({ modeId: "mode_desk", label: "Desk", description: generalModeDescription("Desk") });
    expect(sleepAfterAway.selected).toBe("sleep");

    // Without remembered day mode, falls back to Current, never Away.
    const sleepAfterAwayNoMemory = modeSwitchModel({
      active: active("sleep", "Sleep", "away"),
      modes: MODES_WITH_AWAY,
    });
    expect(sleepAfterAwayNoMemory.day).toEqual({ modeId: "current", label: "Current", description: generalModeDescription("Current") });
    expect(sleepAfterAwayNoMemory.selected).toBe("sleep");

    // Switching Sleep -> Away carries previousModeId = "sleep": must still show Desk.
    const awayAfterSleep = modeSwitchModel({
      active: active("away", "Away", "sleep"),
      modes: MODES_WITH_AWAY,
      rememberedDayModeId: "mode_desk",
    });
    expect(awayAfterSleep.day).toEqual({ modeId: "mode_desk", label: "Desk", description: generalModeDescription("Desk") });
    expect(awayAfterSleep.selected).toBe("away");

    // A stale remembered day mode pointing at Away is ignored.
    const staleRemembered = modeSwitchModel({
      active: active("sleep", "Sleep"),
      modes: MODES_WITH_AWAY,
      rememberedDayModeId: "away",
    });
    expect(staleRemembered.day).toEqual({ modeId: "current", label: "Current", description: generalModeDescription("Current") });
  });

  it("uses a customer's own mode named Away (any case) as-is and never makes it the day mode", () => {
    const deskOn = modeSwitchModel({ active: active("mode_desk", "Desk"), modes: MODES_WITH_CUSTOM_AWAY });
    expect(deskOn.away).toEqual({ modeId: "mode_custom_away", label: "Away", description: generalModeDescription("Away") });
    expect(deskOn.others.map((o) => o.modeId)).not.toContain("mode_custom_away");

    const customAwayOn = modeSwitchModel({
      active: active("mode_custom_away", "Away"),
      modes: MODES_WITH_CUSTOM_AWAY,
      rememberedDayModeId: "mode_desk",
    });
    expect(customAwayOn.day).toEqual({ modeId: "mode_desk", label: "Desk", description: generalModeDescription("Desk") });
    expect(customAwayOn.selected).toBe("away");

    const sleepAfterCustomAway = modeSwitchModel({
      active: active("sleep", "Sleep", "mode_custom_away"),
      modes: MODES_WITH_CUSTOM_AWAY,
      rememberedDayModeId: "mode_desk",
    });
    expect(sleepAfterCustomAway.day).toEqual({ modeId: "mode_desk", label: "Desk", description: generalModeDescription("Desk") });
    expect(sleepAfterCustomAway.selected).toBe("sleep");

    // Stale browser memory pointing to a custom Away id is also ignored.
    const staleCustomAway = modeSwitchModel({
      active: active("sleep", "Sleep"),
      modes: MODES_WITH_CUSTOM_AWAY,
      rememberedDayModeId: "mode_custom_away",
    });
    expect(staleCustomAway.day).toEqual({ modeId: "current", label: "Current", description: generalModeDescription("Current") });

    // Case-insensitive match keeps the customer's own capitalisation.
    const lowerCustom = [...MODES, mode("mode_lower_away", "away", false)];
    expect(modeSwitchModel({ active: active("mode_desk", "Desk"), modes: lowerCustom }).away).toEqual({
      modeId: "mode_lower_away",
      label: "away",
      description: generalModeDescription("away"),
    });
  });

  it("keeps the mode Sleep was switched from as the day segment while Sleep is on", () => {
    const model = modeSwitchModel({ active: active("sleep", "Sleep", "mode_desk"), modes: MODES });
    expect(model.day.label).toBe("Desk");
    expect(model.selected).toBe("sleep");
  });

  it("falls back to the last day mode this browser saw, then to Current", () => {
    expect(modeSwitchModel({ active: active("sleep", "Sleep"), modes: MODES, rememberedDayModeId: "work" }).day.label).toBe("Work");
    expect(modeSwitchModel({ active: active("sleep", "Sleep"), modes: MODES }).day).toEqual({
      modeId: "current",
      label: "Current",
      description: generalModeDescription("Current"),
    });
    // A remembered mode that no longer exists is ignored.
    expect(modeSwitchModel({ active: active("sleep", "Sleep"), modes: MODES, rememberedDayModeId: "gone" }).day.modeId).toBe("current");
  });

  it("never misreports: any other active mode is the day segment, named and selected", () => {
    const model = modeSwitchModel({ active: active("travelling", "Travelling"), modes: MODES });
    expect(model.day).toEqual({ modeId: "travelling", label: "Travelling", description: generalModeDescription("Travelling") });
    expect(model.selected).toBe("day");
  });

  it("hard-codes no names: a customer's own Sleep and built-in Away names are used", () => {
    const renamed = MODES_WITH_AWAY.map((m) =>
      m.id === "sleep" ? { ...m, name: "Night" } : m.id === "away" ? { ...m, name: "Out" } : m,
    );
    const model = modeSwitchModel({ active: null, modes: renamed });
    expect(model.sleep.label).toBe("Night");
    expect(model.sleep.description).toBe(SLEEP_MODE_DESCRIPTION);
    expect(model.away).toEqual({ modeId: "away", label: "Out", description: AWAY_MODE_DESCRIPTION });
  });

  it("derives mode descriptions from routing rather than id, handling changed Sleep, renamed Away, row: channels and no Away", () => {
    // Stock Sleep, even with in-app on normal/low, keeps Sleep's sentence; changed Sleep falls back to general.
    const sleepWithInApp = [
      mode("mode_desk", "Desk", false, STOCK_AWAY_ROUTING),
      mode("sleep", "Sleep", true, routing(["telegram"], ["in-app"], ["in-app"])),
    ];
    const m1 = modeSwitchModel({ active: active("mode_desk", "Desk"), modes: sleepWithInApp });
    expect(m1.day.description).toBe("Your alerts, as set for Desk. Your agents see this and may act accordingly.");
    expect(m1.away).toBeNull();
    expect(m1.sleep.description).toBe(
      "Only urgent things reach you outside Arc. The rest waits in your Inbox. Your agents see this and may act accordingly.",
    );

    const changedSleep = [
      mode("mode_desk", "Desk"),
      mode("sleep", "Sleep", true, routing(["push"], ["push"], [])),
    ];
    expect(modeSwitchModel({ active: active("mode_desk", "Desk"), modes: changedSleep }).sleep.description).toBe(
      "Your alerts, as set for Sleep. Your agents see this and may act accordingly.",
    );

    // Sleep with no outside channel on urgent falls back to general.
    const silentSleep = [mode("mode_desk", "Desk"), mode("sleep", "Sleep", true, routing(["in-app"], [], []))];
    expect(modeSwitchModel({ active: active("mode_desk", "Desk"), modes: silentSleep }).sleep.description).toBe(
      "Your alerts, as set for Sleep. Your agents see this and may act accordingly.",
    );

    // Renamed Away with wildcard (*) still gets Away's sentence; Away without push/* falls back to general.
    const renamedAwayWildcard = [
      mode("mode_desk", "Desk"),
      mode("away", "Out and about", true, routing(["*"], ["*"], ["in-app"])),
      mode("sleep", "Sleep", true, STOCK_SLEEP_ROUTING),
    ];
    expect(modeSwitchModel({ active: active("mode_desk", "Desk"), modes: renamedAwayWildcard }).away?.description).toBe(
      "Things that matter reach your phone too. Your agents see this and may act accordingly.",
    );

    const emailOnlyAway = [
      mode("mode_desk", "Desk"),
      mode("away", "Out and about", true, routing(["email"], ["email"], [])),
      mode("sleep", "Sleep", true, STOCK_SLEEP_ROUTING),
    ];
    expect(modeSwitchModel({ active: active("mode_desk", "Desk"), modes: emailOnlyAway }).away?.description).toBe(
      "Your alerts, as set for Out and about. Your agents see this and may act accordingly.",
    );

    // Any row: channel reference falls back to the general sentence for both Sleep and Away.
    const rowRefModes = [
      mode("mode_desk", "Desk"),
      mode("away", "Away", true, routing(["push", "row:r1"], ["push"], [])),
      mode("sleep", "Sleep", true, routing(["row:r2"], [], [])),
    ];
    const rowModel = modeSwitchModel({ active: active("mode_desk", "Desk"), modes: rowRefModes });
    expect(rowModel.away?.description).toBe("Your alerts, as set for Away. Your agents see this and may act accordingly.");
    expect(rowModel.sleep.description).toBe("Your alerts, as set for Sleep. Your agents see this and may act accordingly.");
  });

  it("remembers only day modes, never Sleep or Away (built-in or custom)", () => {
    rememberDayMode("sleep", MODES_WITH_AWAY);
    expect(readRememberedDayMode()).toBeNull();
    rememberDayMode("away", MODES_WITH_AWAY);
    expect(readRememberedDayMode()).toBeNull();
    rememberDayMode("mode_custom_away", MODES_WITH_CUSTOM_AWAY);
    expect(readRememberedDayMode()).toBeNull();
    rememberDayMode("mode_desk", MODES_WITH_CUSTOM_AWAY);
    expect(localStorage.getItem(LAST_DAY_MODE_KEY)).toBe("mode_desk");
    // Switching to Away afterwards must not overwrite Desk.
    rememberDayMode("mode_custom_away", MODES_WITH_CUSTOM_AWAY);
    expect(localStorage.getItem(LAST_DAY_MODE_KEY)).toBe("mode_desk");
  });
});
