/** @vitest-environment jsdom */

import { act, cleanup, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useVoiceShortcut } from "@/hooks/useVoiceShortcut";
import { voiceShortcutActionForPhase, type VoiceShortcut } from "@/lib/voice-shortcut";

const device = vi.hoisted(() => ({ mobile: false, finePointer: true }));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => device.mobile,
}));

const originalMatchMedia = window.matchMedia;

function matchMediaStub(query: string) {
  return {
    matches: /pointer|hover/.test(query) ? device.finePointer : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  } as MediaQueryList;
}

const F8: VoiceShortcut = { code: "F8", key: "F8", ctrl: false, alt: false, shift: false, meta: false };
const CTRL_ALT_V: VoiceShortcut = { code: "KeyV", key: "v", ctrl: true, alt: true, shift: false, meta: false };

const calls = { start: vi.fn(), stop: vi.fn() };

/**
 * The composer in miniature: the recorder phase decides what a press means,
 * the composer's own form is the one editable region the chord fires from,
 * and a rename box stands in for every other input on the page.
 */
function Harness({
  shortcut,
  initialPhase = "idle",
  dialog = false,
}: {
  shortcut: VoiceShortcut | null;
  initialPhase?: string;
  dialog?: boolean;
}) {
  const [phase, setPhase] = useState(initialPhase);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const formRef = useRef<HTMLFormElement>(null);

  useVoiceShortcut({
    shortcut,
    isAllowedEditable: (element) => formRef.current?.contains(element) === true,
    onTrigger: () => {
      const action = voiceShortcutActionForPhase(phaseRef.current);
      if (action === "start") {
        calls.start();
        setPhase("recording");
      } else if (action === "stop") {
        calls.stop();
        setPhase("idle");
      }
    },
  });

  return (
    <>
      <form ref={formRef}>
        <textarea aria-label="Message" />
      </form>
      <input aria-label="Rename chat" />
      <div contentEditable suppressContentEditableWarning aria-label="Note" tabIndex={0}>note</div>
      <output aria-label="Phase">{phase}</output>
      {dialog ? <div role="dialog">A modal</div> : null}
    </>
  );
}

function press(init: KeyboardEventInit, target: Element = document.activeElement ?? document.body) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

beforeEach(() => {
  device.mobile = false;
  device.finePointer = true;
  window.matchMedia = matchMediaStub;
  calls.start.mockClear();
  calls.stop.mockClear();
});

afterEach(() => {
  cleanup();
  window.matchMedia = originalMatchMedia;
});

describe("useVoiceShortcut", () => {
  it("starts on the first press and stops on the second", () => {
    render(<Harness shortcut={F8} />);

    const first = press({ key: "F8", code: "F8" });
    expect(calls.start).toHaveBeenCalledOnce();
    expect(first.defaultPrevented).toBe(true);
    expect(screen.getByLabelText("Phase")).toHaveTextContent("recording");

    press({ key: "F8", code: "F8" });
    expect(calls.stop).toHaveBeenCalledOnce();
    expect(screen.getByLabelText("Phase")).toHaveTextContent("idle");
  });

  it("does nothing when no binding is set", () => {
    render(<Harness shortcut={null} />);
    const event = press({ key: "F8", code: "F8" });
    expect(calls.start).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("needs the whole chord, and only the chord", () => {
    render(<Harness shortcut={CTRL_ALT_V} />);
    press({ key: "v", code: "KeyV", ctrlKey: true });
    press({ key: "v", code: "KeyV", altKey: true });
    press({ key: "V", code: "KeyV", ctrlKey: true, altKey: true, shiftKey: true });
    expect(calls.start).not.toHaveBeenCalled();

    press({ key: "v", code: "KeyV", ctrlKey: true, altKey: true });
    expect(calls.start).toHaveBeenCalledOnce();
  });

  it("fires from the composer's own textarea", () => {
    render(<Harness shortcut={CTRL_ALT_V} />);
    const textarea = screen.getByLabelText("Message");
    textarea.focus();
    press({ key: "v", code: "KeyV", ctrlKey: true, altKey: true }, textarea);
    expect(calls.start).toHaveBeenCalledOnce();
  });

  it("is ignored while focus is in another input or an editable region", () => {
    render(<Harness shortcut={F8} />);
    const rename = screen.getByLabelText("Rename chat");
    rename.focus();
    press({ key: "F8", code: "F8" }, rename);
    expect(calls.start).not.toHaveBeenCalled();

    const note = screen.getByLabelText("Note");
    Object.defineProperty(note, "isContentEditable", { configurable: true, value: true });
    note.focus();
    press({ key: "F8", code: "F8" }, note);
    expect(calls.start).not.toHaveBeenCalled();

    rename.blur();
    note.blur();
    press({ key: "F8", code: "F8" }, document.body);
    expect(calls.start).toHaveBeenCalledOnce();
  });

  it("is ignored while a dialog is open", () => {
    render(<Harness shortcut={F8} dialog />);
    press({ key: "F8", code: "F8" });
    expect(calls.start).not.toHaveBeenCalled();
  });

  it("never interrupts a send, and does not double up on a key held down", () => {
    render(<Harness shortcut={F8} initialPhase="sending" />);
    press({ key: "F8", code: "F8" });
    expect(calls.start).not.toHaveBeenCalled();
    expect(calls.stop).not.toHaveBeenCalled();

    cleanup();
    render(<Harness shortcut={F8} />);
    press({ key: "F8", code: "F8", repeat: true });
    expect(calls.start).not.toHaveBeenCalled();
  });

  it("starts the next note from a continue-listening wait", () => {
    render(<Harness shortcut={F8} initialPhase="waiting" />);
    press({ key: "F8", code: "F8" });
    expect(calls.start).toHaveBeenCalledOnce();
    expect(calls.stop).not.toHaveBeenCalled();
  });

  it("is a no-op on mobile and on a touch-only device", () => {
    device.mobile = true;
    render(<Harness shortcut={F8} />);
    press({ key: "F8", code: "F8" });
    expect(calls.start).not.toHaveBeenCalled();
    cleanup();

    device.mobile = false;
    device.finePointer = false;
    render(<Harness shortcut={F8} />);
    press({ key: "F8", code: "F8" });
    expect(calls.start).not.toHaveBeenCalled();
  });

  it("leaves a key another handler already consumed alone", () => {
    render(<Harness shortcut={F8} />);
    const event = new KeyboardEvent("keydown", { key: "F8", code: "F8", bubbles: true, cancelable: true });
    event.preventDefault();
    act(() => {
      document.body.dispatchEvent(event);
    });
    expect(calls.start).not.toHaveBeenCalled();
  });

  it("stops listening when the binding is cleared", () => {
    const { rerender } = render(<Harness shortcut={F8} />);
    rerender(<Harness shortcut={null} />);
    press({ key: "F8", code: "F8" });
    expect(calls.start).not.toHaveBeenCalled();
  });
});
