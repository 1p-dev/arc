/** @vitest-environment jsdom */
import { useEffect, useMemo, useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { ActiveContactMode, ContactNotificationMode, ModeRoutingTable } from "@/gateway/notificationsApi";
import { PEEK_OPEN_MS } from "@/hooks/useSidebarPeek";
import { AWAY_MODE_DESCRIPTION, SLEEP_MODE_DESCRIPTION, generalModeDescription, modeSwitchModel, readRememberedDayMode, rememberDayMode } from "./inbox-mode";
import { InboxModeSwitch } from "./InboxParts";

vi.mock("sonner", () => ({ toast: vi.fn() }));

/** jsdom has no PointerEvent, so `pointerType` would be lost; a mouse unless the test says otherwise. */
class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  constructor(type: string, props: PointerEventInit = {}) {
    super(type, props);
    this.pointerId = props.pointerId ?? 1;
    this.pointerType = props.pointerType ?? "mouse";
  }
}
const OriginalPointerEvent = window.PointerEvent;
beforeAll(() => {
  window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
});
afterAll(() => {
  window.PointerEvent = OriginalPointerEvent;
});

function routing(urgent: string[], normal: string[], low: string[]): ModeRoutingTable {
  return {
    urgent: { channels: urgent, strategy: "all-at-once" },
    normal: { channels: normal, strategy: "all-at-once" },
    low: { channels: low, strategy: "all-at-once" },
  };
}

function makeMode(id: string, name: string, builtIn = false, customRouting?: ModeRoutingTable): ContactNotificationMode {
  return {
    id,
    contactId: "me",
    name,
    builtIn,
    routing:
      customRouting ??
      (id === "sleep"
        ? routing(["push", "telegram"], [], [])
        : id === "away" || name.toLowerCase() === "away"
          ? routing(["push", "in-app"], ["push", "in-app"], ["in-app"])
          : ({} as ModeRoutingTable)),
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

afterEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.useRealTimers();
});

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

    // No native title over our dark tooltip; focusing reveals the full uncut name inside the tooltip.
    expect(dayBtn).not.toHaveAttribute("title");
    expect(dayBtn.querySelector("span.truncate")).not.toBeNull();
    expect(awayBtn).toHaveClass("shrink-0", "whitespace-nowrap");
    expect(sleepBtn).toHaveClass("shrink-0", "whitespace-nowrap");

    act(() => dayBtn.focus());
    expect(document.querySelector("[data-inbox-mode-label-text]")).toHaveTextContent(generalModeDescription(longName));
  });

  it("shows each mode's words on hover and keyboard focus, links aria-describedby, and keeps the chosen button styled on", async () => {
    vi.useFakeTimers();
    const modes = [
      makeMode("mode_desk", "Desk"),
      makeMode("away", "Away", true),
      makeMode("sleep", "Sleep", true),
    ];
    const model = modeSwitchModel({
      active: { contactId: "me", modeId: "sleep", modeName: "Sleep", previousModeId: "mode_desk", setBy: { kind: "operator" }, setAt: "" },
      modes,
    });
    render(<InboxModeSwitch mode={model} onMode={vi.fn()} />);

    const sleepBtn = screen.getByRole("radio", { name: "Sleep" });
    const awayBtn = screen.getByRole("radio", { name: "Away" });
    expect(sleepBtn).toHaveAttribute("data-state", "on");
    expect(sleepBtn).toHaveAttribute("aria-checked", "true");
    expect(sleepBtn).not.toHaveAttribute("aria-describedby");

    // Hover opens after the standard delay; chosen button keeps data-state="on" and gets aria-describedby.
    fireEvent.pointerEnter(sleepBtn);
    fireEvent.pointerMove(sleepBtn);
    await act(async () => {
      vi.advanceTimersByTime(PEEK_OPEN_MS);
    });
    const label = document.querySelector<HTMLElement>("[data-inbox-mode-label]");
    const text = document.querySelector<HTMLElement>("[data-inbox-mode-label-text]");
    expect(label).not.toBeNull();
    expect(label?.querySelector("[data-popup-arrow]")).not.toBeNull();
    expect(text).toHaveTextContent(SLEEP_MODE_DESCRIPTION);
    expect(sleepBtn).toHaveAttribute("data-state", "on");
    expect(sleepBtn).toHaveAttribute("aria-checked", "true");
    expect(text?.id).toBeTruthy();
    expect(sleepBtn.getAttribute("aria-describedby")).toBe(text?.id);
    // Radix renders a visually hidden tooltip copy; aria-label keeps our span's id unique in the document.
    expect(document.querySelectorAll(`[id="${CSS.escape(text!.id)}"]`)).toHaveLength(1);
    expect(document.querySelectorAll("[data-inbox-mode-label-text]")).toHaveLength(1);

    fireEvent.pointerLeave(sleepBtn);
    await act(async () => {
      vi.advanceTimersByTime(0);
    });

    // Keyboard focus opens at once with Away's words and a unique describedby id.
    act(() => awayBtn.focus());
    const awayText = document.querySelector<HTMLElement>("[data-inbox-mode-label-text]");
    expect(awayText).toHaveTextContent(AWAY_MODE_DESCRIPTION);
    expect(awayBtn.getAttribute("aria-describedby")).toBe(awayText?.id);
    expect(document.querySelectorAll(`[id="${CSS.escape(awayText!.id)}"]`)).toHaveLength(1);
    expect(sleepBtn).toHaveAttribute("data-state", "on");
  });

  it("shows the mode's words as a toast when switched by touch only, not by mouse or keyboard", async () => {
    const modes = [
      makeMode("mode_desk", "Desk"),
      makeMode("away", "Away", true),
      makeMode("sleep", "Sleep", true),
    ];
    const onMode = vi.fn(async () => true);
    const model = modeSwitchModel({
      active: { contactId: "me", modeId: "mode_desk", modeName: "Desk", setBy: { kind: "operator" }, setAt: "" },
      modes,
    });
    render(<InboxModeSwitch mode={model} onMode={onMode} />);

    // Mouse click (even after an earlier cancelled touch): clears touch flag, no toast.
    const awayBtn = screen.getByRole("radio", { name: "Away" });
    fireEvent.pointerDown(awayBtn, { pointerType: "touch" });
    fireEvent.pointerUp(awayBtn, { pointerType: "touch" });
    fireEvent.pointerDown(awayBtn, { pointerType: "mouse" });
    fireEvent.pointerUp(awayBtn, { pointerType: "mouse" });
    fireEvent.click(awayBtn);
    await waitFor(() => expect(onMode).toHaveBeenCalledWith("away"));
    expect(toast).not.toHaveBeenCalled();

    // Keyboard activation (even after an earlier cancelled touch): clears touch flag, no toast.
    const sleepBtn = screen.getByRole("radio", { name: "Sleep" });
    fireEvent.pointerDown(sleepBtn, { pointerType: "touch" });
    fireEvent.pointerUp(sleepBtn, { pointerType: "touch" });
    fireEvent.keyDown(sleepBtn, { key: "Enter" });
    fireEvent.click(sleepBtn);
    await waitFor(() => expect(onMode).toHaveBeenCalledWith("sleep"));
    expect(toast).not.toHaveBeenCalled();

    // Touch tap: toast shows the switched mode's words after the switch succeeds.
    fireEvent.pointerDown(awayBtn, { pointerType: "touch" });
    fireEvent.pointerUp(awayBtn, { pointerType: "touch" });
    fireEvent.click(awayBtn);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(AWAY_MODE_DESCRIPTION));

    // A failed async switch does not fire the success toast.
    vi.mocked(toast).mockClear();
    onMode.mockResolvedValueOnce(false);
    fireEvent.pointerDown(sleepBtn, { pointerType: "touch" });
    fireEvent.pointerUp(sleepBtn, { pointerType: "touch" });
    fireEvent.click(sleepBtn);
    await waitFor(() => expect(onMode).toHaveBeenCalledTimes(4));
    expect(toast).not.toHaveBeenCalled();
  });
});
