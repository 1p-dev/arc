import { describe, expect, it } from "vitest";

import {
  formatVoiceShortcut,
  isVoiceShortcut,
  matchesVoiceShortcut,
  serialiseVoiceShortcut,
  shortcutFromEvent,
  validateVoiceShortcut,
  voiceShortcutActionForPhase,
  voiceShortcutKeyLabel,
  voiceShortcutLabels,
  type ShortcutPlatform,
  type VoiceShortcut,
} from "@/lib/voice-shortcut";

type Mods = Partial<Pick<VoiceShortcut, "ctrl" | "alt" | "shift" | "meta">>;

function binding(code: string, key: string, mods: Mods = {}): VoiceShortcut {
  return { code, key, ctrl: false, alt: false, shift: false, meta: false, ...mods };
}

const ctrl = { ctrl: true };
const alt = { alt: true };
const shift = { shift: true };
const meta = { meta: true };

describe("validateVoiceShortcut", () => {
  const accepted: Array<[string, VoiceShortcut, ShortcutPlatform]> = [
    ["F8 on its own", binding("F8", "F8"), "linux"],
    ["F1 on its own", binding("F1", "F1"), "windows"],
    ["F12 on its own", binding("F12", "F12"), "mac"],
    ["Insert", binding("Insert", "Insert"), "linux"],
    ["Pause", binding("Pause", "Pause"), "windows"],
    ["Scroll Lock", binding("ScrollLock", "ScrollLock"), "windows"],
    ["Numpad 5 with NumLock on", binding("Numpad5", "5"), "linux"],
    ["Numpad 5 with NumLock off", binding("Numpad5", "Clear"), "linux"],
    ["Numpad +", binding("NumpadAdd", "+"), "linux"],
    ["Ctrl+Alt+V", binding("KeyV", "v", { ...ctrl, ...alt }), "linux"],
    ["Ctrl+Shift+R (hard reload is interceptable)", binding("KeyR", "R", { ...ctrl, ...shift }), "windows"],
    ["Alt+K", binding("KeyK", "k", alt), "windows"],
    ["Ctrl+1", binding("Digit1", "1", ctrl), "linux"],
    ["Ctrl+,", binding("Comma", ",", ctrl), "linux"],
    ["Ctrl+F8", binding("F8", "F8", ctrl), "linux"],
    ["Shift+F8", binding("F8", "F8", shift), "linux"],
    ["Ctrl+Numpad 5", binding("Numpad5", "5", ctrl), "linux"],
    ["Cmd+Shift+K on a Mac", binding("KeyK", "k", { ...meta, ...shift }), "mac"],
    ["Cmd+K on a Mac", binding("KeyK", "k", meta), "mac"],
    ["Ctrl+K on a Mac (Ctrl is not the primary modifier there)", binding("KeyK", "k", ctrl), "mac"],
    ["Option+Cmd+K on a Mac", binding("KeyK", "k", { ...meta, ...alt }), "mac"],
    ["Ctrl+C on a Mac (Cmd+C is copy there)", binding("KeyC", "c", ctrl), "mac"],
    ["a code-less key from an odd browser", binding("", "é", { ...ctrl, ...alt }), "linux"],
  ];

  it.each(accepted)("accepts %s", (_label, shortcut, platform) => {
    expect(validateVoiceShortcut(shortcut, platform)).toEqual({ ok: true });
  });

  const refused: Array<[string, VoiceShortcut, ShortcutPlatform, RegExp]> = [
    ["a bare letter", binding("KeyR", "r"), "linux", /R on its own would fire while you type/],
    ["a bare digit", binding("Digit5", "5"), "linux", /5 on its own/],
    ["bare punctuation", binding("Comma", ","), "linux", /, on its own/],
    ["Space", binding("Space", " "), "linux", /Space already has a job/],
    ["Enter", binding("Enter", "Enter"), "linux", /Enter already has a job/],
    ["Tab", binding("Tab", "Tab"), "linux", /Tab already has a job/],
    ["Escape", binding("Escape", "Escape"), "linux", /Escape already has a job/],
    ["Backspace", binding("Backspace", "Backspace"), "linux", /Backspace already has a job/],
    ["an arrow", binding("ArrowUp", "ArrowUp"), "linux", /Up already has a job/],
    ["Ctrl+Enter", binding("Enter", "Enter", ctrl), "linux", /Enter already has a job/],
    ["Shift+Enter (a new line)", binding("Enter", "Enter", shift), "linux", /Enter already has a job/],
    ["Ctrl+Space", binding("Space", " ", ctrl), "mac", /Space already has a job/],
    ["Ctrl+Tab", binding("Tab", "Tab", ctrl), "linux", /Tab already has a job/],
    ["Shift+R (a capital letter)", binding("KeyR", "R", shift), "linux", /Shift\+R is how you type R/],
    ["Shift+5 (a symbol)", binding("Digit5", "%", shift), "linux", /Shift\+5 is how you type 5/],
    ["Shift+, (a symbol)", binding("Comma", "<", shift), "linux", /Shift\+, is how you type ,/],
    ["Ctrl+C", binding("KeyC", "c", ctrl), "linux", /Ctrl\+C belongs to the browser/],
    ["Ctrl+V", binding("KeyV", "v", ctrl), "windows", /Ctrl\+V belongs to the browser/],
    ["Ctrl+X", binding("KeyX", "x", ctrl), "linux", /Ctrl\+X belongs/],
    ["Ctrl+A", binding("KeyA", "a", ctrl), "linux", /Ctrl\+A belongs/],
    ["Ctrl+Z", binding("KeyZ", "z", ctrl), "linux", /Ctrl\+Z belongs/],
    ["Ctrl+Y", binding("KeyY", "y", ctrl), "linux", /Ctrl\+Y belongs/],
    ["Ctrl+S", binding("KeyS", "s", ctrl), "linux", /Ctrl\+S belongs/],
    ["Ctrl+P", binding("KeyP", "p", ctrl), "linux", /Ctrl\+P belongs/],
    ["Ctrl+F", binding("KeyF", "f", ctrl), "linux", /Ctrl\+F belongs/],
    ["Ctrl+N", binding("KeyN", "n", ctrl), "linux", /Ctrl\+N belongs/],
    ["Ctrl+T", binding("KeyT", "t", ctrl), "linux", /Ctrl\+T belongs/],
    ["Ctrl+W", binding("KeyW", "w", ctrl), "linux", /Ctrl\+W belongs/],
    ["Ctrl+R", binding("KeyR", "r", ctrl), "linux", /Ctrl\+R belongs/],
    ["Ctrl+L", binding("KeyL", "l", ctrl), "linux", /Ctrl\+L belongs/],
    ["Ctrl+Shift+T (reopen tab)", binding("KeyT", "T", { ...ctrl, ...shift }), "linux", /Ctrl\+Shift\+T belongs/],
    ["Ctrl+Shift+N (private window)", binding("KeyN", "N", { ...ctrl, ...shift }), "windows", /Ctrl\+Shift\+N belongs/],
    ["Ctrl+Shift+W (close window)", binding("KeyW", "W", { ...ctrl, ...shift }), "linux", /Ctrl\+Shift\+W belongs/],
    ["Cmd+C on a Mac", binding("KeyC", "c", meta), "mac", /Cmd\+C belongs to the browser/],
    ["Cmd+W on a Mac", binding("KeyW", "w", meta), "mac", /Cmd\+W belongs/],
    ["Cmd+Q on a Mac", binding("KeyQ", "q", meta), "mac", /Cmd\+Q belongs to macOS/],
    ["Cmd+H on a Mac", binding("KeyH", "h", meta), "mac", /Cmd\+H belongs to macOS/],
    ["Cmd+Tab on a Mac", binding("Tab", "Tab", meta), "mac", /Tab already has a job/],
    ["Alt+F4 on Windows", binding("F4", "F4", alt), "windows", /Alt\+F4 closes the window/],
    ["Alt+Tab", binding("Tab", "Tab", alt), "windows", /Tab already has a job/],
    ["Win+K on Windows", binding("KeyK", "k", meta), "windows", /Win key belongs to the system/],
    ["Super+K on Linux", binding("KeyK", "k", meta), "linux", /Super key belongs to the system/],
    ["a modifier by itself", binding("ControlLeft", "Control"), "linux", /Hold the modifier/],
    ["an unidentified key", binding("", "Unidentified", ctrl), "linux", /could not be identified/],
  ];

  it.each(refused)("refuses %s", (_label, shortcut, platform, reason) => {
    const verdict = validateVoiceShortcut(shortcut, platform);
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toMatch(reason);
  });

  it("does not refuse Alt+F4 away from Windows", () => {
    expect(validateVoiceShortcut(binding("F4", "F4", alt), "linux")).toEqual({ ok: true });
  });
});

describe("formatting", () => {
  it("renders a bare key as its cap", () => {
    expect(formatVoiceShortcut(binding("F8", "F8"), "linux")).toBe("F8");
    expect(formatVoiceShortcut(binding("Numpad5", "5"), "linux")).toBe("Num 5");
    expect(formatVoiceShortcut(binding("NumpadAdd", "+"), "linux")).toBe("Num +");
    expect(formatVoiceShortcut(binding("ScrollLock", "ScrollLock"), "linux")).toBe("Scroll Lock");
    expect(formatVoiceShortcut(binding("Insert", "Insert"), "linux")).toBe("Insert");
  });

  it("orders modifiers and names the key from its code", () => {
    expect(formatVoiceShortcut(binding("KeyR", "R", { ...ctrl, ...shift }), "linux")).toBe("Ctrl+Shift+R");
    expect(formatVoiceShortcut(binding("KeyR", "R", { ...ctrl, ...shift }), "windows")).toBe("Ctrl+Shift+R");
    expect(formatVoiceShortcut(binding("Digit1", "1", ctrl), "linux")).toBe("Ctrl+1");
    expect(formatVoiceShortcut(binding("Comma", ",", ctrl), "linux")).toBe("Ctrl+,");
    expect(formatVoiceShortcut(binding("KeyK", "k", { ...ctrl, ...alt, ...shift }), "windows")).toBe("Ctrl+Alt+Shift+K");
  });

  it("uses Mac names for the Mac", () => {
    expect(formatVoiceShortcut(binding("KeyK", "k", { ...meta, ...alt }), "mac")).toBe("Option+Cmd+K");
    expect(formatVoiceShortcut(binding("KeyK", "k", { ...meta, ...shift, ...ctrl }), "mac")).toBe("Ctrl+Shift+Cmd+K");
    expect(voiceShortcutLabels(binding("F8", "F8", alt), "mac")).toEqual(["Option", "F8"]);
  });

  it("names the Meta key after the platform", () => {
    expect(formatVoiceShortcut(binding("KeyK", "k", { ...meta, ...ctrl }), "windows")).toBe("Ctrl+Win+K");
    expect(formatVoiceShortcut(binding("KeyK", "k", { ...meta, ...ctrl }), "linux")).toBe("Ctrl+Super+K");
  });

  it("falls back to the key when the code is missing", () => {
    expect(voiceShortcutKeyLabel(binding("", "é"))).toBe("É");
    expect(voiceShortcutKeyLabel(binding("", "F7"))).toBe("F7");
    expect(voiceShortcutKeyLabel(binding("", " "))).toBe("Space");
  });

  it("serialises to one canonical, platform-neutral string", () => {
    expect(serialiseVoiceShortcut(binding("KeyR", "R", { ...ctrl, ...shift }))).toBe("Ctrl+Shift+KeyR");
    expect(serialiseVoiceShortcut(binding("KeyR", "r", { ...ctrl, ...shift }))).toBe("Ctrl+Shift+KeyR");
    expect(serialiseVoiceShortcut(binding("F8", "F8"))).toBe("F8");
    expect(serialiseVoiceShortcut(binding("KeyK", "k", { ...meta, ...alt }))).toBe("Alt+Meta+KeyK");
    expect(serialiseVoiceShortcut(binding("", "é", ctrl))).toBe("Ctrl+é");
  });
});

describe("matching", () => {
  it("requires the modifiers to match exactly", () => {
    const ctrlR = binding("KeyR", "r", ctrl);
    expect(matchesVoiceShortcut({ code: "KeyR", key: "r", ctrlKey: true }, ctrlR)).toBe(true);
    expect(matchesVoiceShortcut({ code: "KeyR", key: "R", ctrlKey: true, shiftKey: true }, ctrlR)).toBe(false);
    expect(matchesVoiceShortcut({ code: "KeyR", key: "r" }, ctrlR)).toBe(false);
    expect(matchesVoiceShortcut({ code: "KeyR", key: "r", ctrlKey: true, altKey: true }, ctrlR)).toBe(false);
    expect(matchesVoiceShortcut({ code: "KeyR", key: "r", metaKey: true }, ctrlR)).toBe(false);
  });

  it("matches F-keys and the numpad on the physical key, not the reported character", () => {
    const f8 = binding("F8", "F8");
    expect(matchesVoiceShortcut({ code: "F8", key: "F8" }, f8)).toBe(true);
    expect(matchesVoiceShortcut({ code: "F8", key: "Unidentified" }, f8)).toBe(true);
    expect(matchesVoiceShortcut({ code: "F9", key: "F8" }, f8)).toBe(false);

    const numpad5 = binding("Numpad5", "5");
    expect(matchesVoiceShortcut({ code: "Numpad5", key: "Clear" }, numpad5)).toBe(true);
    expect(matchesVoiceShortcut({ code: "Digit5", key: "5" }, numpad5)).toBe(false);
  });

  it("falls back to the key, case-insensitively, when either side has no code", () => {
    const codeless = binding("", "é", ctrl);
    expect(matchesVoiceShortcut({ code: "", key: "É", ctrlKey: true }, codeless)).toBe(true);
    expect(matchesVoiceShortcut({ code: "KeyE", key: "é", ctrlKey: true }, codeless)).toBe(true);
    expect(matchesVoiceShortcut({ code: "", key: "e", ctrlKey: true }, codeless)).toBe(false);
    const withCode = binding("KeyR", "r", ctrl);
    expect(matchesVoiceShortcut({ code: "", key: "R", ctrlKey: true }, withCode)).toBe(true);
    expect(matchesVoiceShortcut({ code: "", key: "", ctrlKey: true }, withCode)).toBe(false);
  });
});

describe("shortcutFromEvent", () => {
  it("waits while only a modifier is down", () => {
    expect(shortcutFromEvent({ code: "ControlLeft", key: "Control", ctrlKey: true })).toBeNull();
    expect(shortcutFromEvent({ code: "ShiftRight", key: "Shift", shiftKey: true })).toBeNull();
    expect(shortcutFromEvent({ code: "MetaLeft", key: "Meta", metaKey: true })).toBeNull();
    expect(shortcutFromEvent({ code: "", key: "" })).toBeNull();
  });

  it("reads the key and every modifier flag", () => {
    expect(shortcutFromEvent({ code: "KeyK", key: "K", ctrlKey: true, shiftKey: true })).toEqual(
      binding("KeyK", "K", { ...ctrl, ...shift }),
    );
    expect(shortcutFromEvent({ code: "F8", key: "F8" })).toEqual(binding("F8", "F8"));
  });
});

describe("isVoiceShortcut", () => {
  it("accepts the persisted shape and nothing else", () => {
    expect(isVoiceShortcut(binding("F8", "F8"))).toBe(true);
    expect(isVoiceShortcut(binding("", "é", ctrl))).toBe(true);
    expect(isVoiceShortcut(null)).toBe(false);
    expect(isVoiceShortcut("F8")).toBe(false);
    expect(isVoiceShortcut({ code: "F8" })).toBe(false);
    expect(isVoiceShortcut({ ...binding("F8", "F8"), ctrl: "yes" })).toBe(false);
    expect(isVoiceShortcut(binding("", ""))).toBe(false);
  });
});

describe("voiceShortcutActionForPhase", () => {
  it("starts from idle and from a continue-listening wait, stops mid-recording, and leaves a send alone", () => {
    expect(voiceShortcutActionForPhase("idle")).toBe("start");
    expect(voiceShortcutActionForPhase("waiting")).toBe("start");
    expect(voiceShortcutActionForPhase("recording")).toBe("stop");
    expect(voiceShortcutActionForPhase("paused")).toBe("stop");
    expect(voiceShortcutActionForPhase("listening")).toBe("stop");
    expect(voiceShortcutActionForPhase("recovered")).toBe("stop");
    expect(voiceShortcutActionForPhase("sending")).toBe("ignore");
    expect(voiceShortcutActionForPhase("warming")).toBe("ignore");
  });
});
