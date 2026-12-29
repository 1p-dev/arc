/** @vitest-environment jsdom */
import { useEffect, useMemo, useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActiveContactMode, ContactNotificationMode } from "@/gateway/notificationsApi";
import { modeSwitchModel, readRememberedDayMode, rememberDayMode } from "./inbox-mode";
import { InboxModeSwitch } from "./InboxParts";

function makeMode(id: string, name: string, builtIn = false): ContactNotificationMode {
  return {
    id,
    contactId: "me",
    name,
    builtIn,
    routing: {} as ContactNotificationMode["routing"],
    instructions: "",
    createdAt: "",
    updatedAt: "",
  };
}

function StatefulSwitch({
  modes,
  initialModeId,
}: {
  modes: readonly ContactNotificationMode[];
  initialModeId: string;
}) {
  const [active, setActive] = useState<ActiveContactMode>(() => {
    const initial = modes.find((m) => m.id === initialModeId)!;
    return { contactId: "me", modeId: initial.id, modeName: initial.name, setBy: { kind: "operator" }, setAt: "" };
  });

  useEffect(() => {
    if (active.modeId) rememberDayMode(active.modeId, modes);
  }, [active.modeId, modes]);

  const model = useMemo(
    () => modeSwitchModel({ active, modes, rememberedDayModeId: readRememberedDayMode() }),
    [active, modes],
  );

  return (
    <InboxModeSwitch
      mode={model}
      onMode={(nextId) => {
        const target = modes.find((m) => m.id === nextId)!;
        setActive((prev) => ({
          contactId: "me",
          modeId: target.id,
          modeName: target.name,
          previousModeId: prev.modeId,
          setBy: { kind: "operator" },
          setAt: "",
        }));
      }}
    />
  );
}

afterEach(() => localStorage.clear());

describe("InboxModeSwitch", () => {
  it("shows Desk, Away and Sleep when an Away mode exists, and keeps Desk across Desk -> Away -> Sleep -> Away -> Desk", () => {
    const modes = [
      makeMode("current", "Current", true),
      makeMode("mode_desk", "Desk", false),
      makeMode("mode_custom_away", "Away", false),
      makeMode("sleep", "Sleep", true),
    ];

    render(<StatefulSwitch modes={modes} initialModeId="mode_desk" />);

    const readButtons = () =>
      screen.getAllByRole("radio").map((el) => ({
        name: el.textContent?.trim(),
        checked: el.getAttribute("aria-checked") === "true",
      }));

    expect(readButtons()).toEqual([
      { name: "Desk", checked: true },
      { name: "Away", checked: false },
      { name: "Sleep", checked: false },
    ]);

    fireEvent.click(screen.getByRole("radio", { name: "Away" }));
    expect(readButtons()).toEqual([
      { name: "Desk", checked: false },
      { name: "Away", checked: true },
      { name: "Sleep", checked: false },
    ]);

    fireEvent.click(screen.getByRole("radio", { name: "Sleep" }));
    expect(readButtons()).toEqual([
      { name: "Desk", checked: false },
      { name: "Away", checked: false },
      { name: "Sleep", checked: true },
    ]);

    fireEvent.click(screen.getByRole("radio", { name: "Away" }));
    expect(readButtons()).toEqual([
      { name: "Desk", checked: false },
      { name: "Away", checked: true },
      { name: "Sleep", checked: false },
    ]);

    fireEvent.click(screen.getByRole("radio", { name: "Desk" }));
    expect(readButtons()).toEqual([
      { name: "Desk", checked: true },
      { name: "Away", checked: false },
      { name: "Sleep", checked: false },
    ]);
  });

  it("shows only Desk and Sleep when no Away mode exists", () => {
    const modes = [
      makeMode("current", "Current", true),
      makeMode("mode_desk", "Desk", false),
      makeMode("sleep", "Sleep", true),
    ];
    const onMode = vi.fn();
    const model = modeSwitchModel({
      active: { contactId: "me", modeId: "mode_desk", modeName: "Desk", setBy: { kind: "operator" }, setAt: "" },
      modes,
    });
    render(<InboxModeSwitch mode={model} onMode={onMode} />);
    expect(screen.getAllByRole("radio").map((el) => el.textContent?.trim())).toEqual(["Desk", "Sleep"]);
  });

  it("truncates a long day-mode name while keeping Away and Sleep unclipped", () => {
    const longName = "Deep focus without any interruptions";
    const modes = [
      makeMode("mode_long", longName, false),
      makeMode("away", "Away", true),
      makeMode("sleep", "Sleep", true),
    ];
    const model = modeSwitchModel({
      active: { contactId: "me", modeId: "mode_long", modeName: longName, setBy: { kind: "operator" }, setAt: "" },
      modes,
    });
    render(<InboxModeSwitch mode={model} onMode={vi.fn()} />);

    const dayBtn = screen.getByRole("radio", { name: longName });
    const awayBtn = screen.getByRole("radio", { name: "Away" });
    const sleepBtn = screen.getByRole("radio", { name: "Sleep" });

    expect(dayBtn).toHaveAttribute("title", longName);
    expect(dayBtn.querySelector("span.truncate")).not.toBeNull();
    expect(awayBtn).toHaveClass("shrink-0", "whitespace-nowrap");
    expect(sleepBtn).toHaveClass("shrink-0", "whitespace-nowrap");
  });
});
