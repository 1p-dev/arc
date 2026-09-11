/**
 * The keyboard shortcut that starts and stops a voice note in chat.
 *
 * Pure: parse a keydown into a binding, decide whether that binding is one we
 * accept, render it for a platform, and match later keydowns against it. The
 * window subscription lives in `hooks/useVoiceShortcut.ts`; persistence in
 * `contexts/VoiceSettingsContext.tsx`.
 *
 * A binding is matched on `code` (the physical key) so it survives NumLock and
 * layout changes: Numpad5 reports `key` "5" or "Clear" depending on NumLock,
 * and F8 is F8 whatever the layout. `key` is kept as the label fallback for
 * the odd browser that reports an empty `code`.
 */

export interface VoiceShortcut {
  /** `KeyboardEvent.code` at capture, e.g. "F8", "KeyR", "Numpad5". */
  code: string;
  /** `KeyboardEvent.key` at capture, e.g. "F8", "r", "5". Display fallback and secondary match. */
  key: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
}

export type ShortcutPlatform = "mac" | "windows" | "linux";

/** `reason` is set exactly when `ok` is false (the ui tsconfig is not strict, so no discriminated union). */
export interface VoiceShortcutValidation {
  ok: boolean;
  reason?: string;
}

/** The subset of KeyboardEvent the module reads, so tests can pass plain objects. */
export interface ShortcutKeyEvent {
  code?: string;
  key?: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
}

const MODIFIER_CODES = new Set([
  "ControlLeft", "ControlRight", "AltLeft", "AltRight", "ShiftLeft", "ShiftRight",
  "MetaLeft", "MetaRight", "OSLeft", "OSRight", "AltGraph", "Fn", "FnLock",
]);
const MODIFIER_KEYS = new Set(["Control", "Alt", "Shift", "Meta", "AltGraph", "Fn", "FnLock", "OS"]);

/** Keys that stand on their own: nothing in a browser or an editor wants them bare. */
const STANDALONE_CODES = new Set(["Insert", "Pause", "ScrollLock"]);

/** Keys with a job in chat or in the browser whatever modifier is held. */
const RESERVED_CODES = new Set([
  "Space", "Enter", "NumpadEnter", "Tab", "Escape", "Backspace", "Delete",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown",
  "CapsLock", "NumLock", "ContextMenu", "PrintScreen", "Power", "Sleep", "WakeUp",
]);
const RESERVED_KEYS = new Set([
  " ", "Spacebar", "Enter", "Tab", "Escape", "Esc", "Backspace", "Delete",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Up", "Down", "Left", "Right",
  "Home", "End", "PageUp", "PageDown", "CapsLock", "NumLock", "ContextMenu", "PrintScreen",
]);

const PUNCTUATION_CODE_LABELS: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
  IntlBackslash: "\\",
  IntlRo: "\\",
  IntlYen: "¥",
};

const NUMPAD_CODE_LABELS: Record<string, string> = {
  NumpadAdd: "+",
  NumpadSubtract: "-",
  NumpadMultiply: "*",
  NumpadDivide: "/",
  NumpadDecimal: ".",
  NumpadComma: ",",
  NumpadEqual: "=",
  NumpadParenLeft: "(",
  NumpadParenRight: ")",
};

const RESERVED_CODE_LABELS: Record<string, string> = {
  Space: "Space",
  Enter: "Enter",
  NumpadEnter: "Enter",
  Tab: "Tab",
  Escape: "Escape",
  Backspace: "Backspace",
  Delete: "Delete",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
  PageUp: "Page Up",
  PageDown: "Page Down",
  CapsLock: "Caps Lock",
  NumLock: "Num Lock",
  ContextMenu: "Menu",
  PrintScreen: "Print Screen",
  ScrollLock: "Scroll Lock",
  Insert: "Insert",
  Pause: "Pause",
};

/**
 * Letters the browser or the OS owns with the primary modifier (Ctrl, or Cmd
 * on a Mac). Some of these a page cannot even intercept (a new tab, a closed
 * window), so none of them are offered.
 */
const OWNED_PRIMARY_LETTERS = new Set(["C", "V", "X", "A", "Z", "Y", "S", "P", "F", "N", "T", "W", "R", "L"]);
/** With Shift as well: reopen tab, new private window, close window, cycle tabs. */
const OWNED_PRIMARY_SHIFT_LETTERS = new Set(["N", "T", "W"]);
/** Cmd chords macOS itself answers before the browser sees them. */
const OWNED_MAC_META_LETTERS = new Set(["Q", "H", "M"]);

type KeyKind =
  | "modifier"
  | "fkey"
  | "letter"
  | "digit"
  | "numpad"
  | "punctuation"
  | "standalone"
  | "reserved"
  | "unknown";

function classifyCode(code: string): KeyKind | null {
  if (!code) return null;
  if (MODIFIER_CODES.has(code)) return "modifier";
  if (/^F([1-9]|1\d|2[0-4])$/.test(code)) return "fkey";
  if (/^Key[A-Z]$/.test(code)) return "letter";
  if (/^Digit[0-9]$/.test(code)) return "digit";
  if (code === "NumpadEnter") return "reserved";
  if (/^Numpad/.test(code)) return "numpad";
  if (code in PUNCTUATION_CODE_LABELS) return "punctuation";
  if (STANDALONE_CODES.has(code)) return "standalone";
  if (RESERVED_CODES.has(code)) return "reserved";
  return null;
}

function classifyKey(key: string): KeyKind {
  if (!key || key === "Unidentified" || key === "Dead") return "unknown";
  if (MODIFIER_KEYS.has(key)) return "modifier";
  if (/^F([1-9]|1\d|2[0-4])$/.test(key)) return "fkey";
  if (RESERVED_KEYS.has(key)) return "reserved";
  if (key.length === 1) {
    if (/\p{L}/u.test(key)) return "letter";
    if (/\p{N}/u.test(key)) return "digit";
    if (/\s/.test(key)) return "reserved";
    return "punctuation";
  }
  if (key === "Insert" || key === "Pause" || key === "ScrollLock") return "standalone";
  return "unknown";
}

function classify(shortcut: Pick<VoiceShortcut, "code" | "key">): KeyKind {
  return classifyCode(shortcut.code) ?? classifyKey(shortcut.key);
}

/** The letter a `KeyA`-style code names, or the key itself, upper-cased. */
function letterOf(shortcut: Pick<VoiceShortcut, "code" | "key">): string {
  const fromCode = /^Key([A-Z])$/.exec(shortcut.code);
  if (fromCode) return fromCode[1];
  return shortcut.key.length === 1 ? shortcut.key.toUpperCase() : shortcut.key;
}

export function isModifierKey(event: ShortcutKeyEvent): boolean {
  return MODIFIER_CODES.has(event.code ?? "") || MODIFIER_KEYS.has(event.key ?? "");
}

/**
 * Read a keydown as a binding. Returns null while only a modifier is down,
 * so a capture can keep waiting for the key that completes the chord.
 */
export function shortcutFromEvent(event: ShortcutKeyEvent): VoiceShortcut | null {
  if (isModifierKey(event)) return null;
  const code = event.code ?? "";
  const key = event.key ?? "";
  if (!code && !key) return null;
  return {
    code,
    key,
    ctrl: event.ctrlKey === true,
    alt: event.altKey === true,
    shift: event.shiftKey === true,
    meta: event.metaKey === true,
  };
}

export function detectShortcutPlatform(): ShortcutPlatform {
  if (typeof navigator === "undefined") return "linux";
  const platform = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
  if (/Mac|iPhone|iPad|iPod/i.test(platform)) return "mac";
  if (/Win/i.test(platform)) return "windows";
  return "linux";
}

function metaLabel(platform: ShortcutPlatform): string {
  if (platform === "mac") return "Cmd";
  if (platform === "windows") return "Win";
  return "Super";
}

/** The key's own label, without modifiers: "F8", "R", "Num 5", "Scroll Lock". */
export function voiceShortcutKeyLabel(shortcut: Pick<VoiceShortcut, "code" | "key">): string {
  const { code, key } = shortcut;
  const kind = classify(shortcut);
  if (kind === "fkey") return classifyCode(code) === "fkey" ? code : key.toUpperCase();
  if (kind === "letter" || kind === "digit") {
    const fromCode = /^(?:Key|Digit)(.)$/.exec(code);
    return (fromCode ? fromCode[1] : key).toUpperCase();
  }
  if (kind === "numpad") {
    const symbol = NUMPAD_CODE_LABELS[code] ?? /^Numpad(\d)$/.exec(code)?.[1];
    return symbol ? `Num ${symbol}` : code.replace(/^Numpad/, "Num ");
  }
  if (kind === "punctuation") {
    return PUNCTUATION_CODE_LABELS[code] ?? key;
  }
  if (code in RESERVED_CODE_LABELS) return RESERVED_CODE_LABELS[code];
  if (kind === "reserved" || kind === "standalone") return key === " " ? "Space" : key;
  if (key.length === 1) return key.toUpperCase();
  return key || code || "?";
}

/** Keycap labels in modifier order, platform-aware: ["Ctrl", "Shift", "R"]. */
export function voiceShortcutLabels(
  shortcut: VoiceShortcut,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): string[] {
  const labels: string[] = [];
  if (platform === "mac") {
    if (shortcut.ctrl) labels.push("Ctrl");
    if (shortcut.alt) labels.push("Option");
    if (shortcut.shift) labels.push("Shift");
    if (shortcut.meta) labels.push("Cmd");
  } else {
    if (shortcut.ctrl) labels.push("Ctrl");
    if (shortcut.alt) labels.push("Alt");
    if (shortcut.shift) labels.push("Shift");
    if (shortcut.meta) labels.push(metaLabel(platform));
  }
  labels.push(voiceShortcutKeyLabel(shortcut));
  return labels;
}

/** One-line rendering for tooltips and messages: "Ctrl+Shift+R", "F8". */
export function formatVoiceShortcut(
  shortcut: VoiceShortcut,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): string {
  return voiceShortcutLabels(shortcut, platform).join("+");
}

/**
 * Canonical, platform-neutral string: "Ctrl+Shift+KeyR", "F8", "Meta+Alt+KeyK".
 * Equal bindings serialise identically, which is what settings comparisons use.
 */
export function serialiseVoiceShortcut(shortcut: VoiceShortcut): string {
  const parts: string[] = [];
  if (shortcut.ctrl) parts.push("Ctrl");
  if (shortcut.alt) parts.push("Alt");
  if (shortcut.shift) parts.push("Shift");
  if (shortcut.meta) parts.push("Meta");
  parts.push(shortcut.code || shortcut.key);
  return parts.join("+");
}

function hasModifier(shortcut: VoiceShortcut): boolean {
  return shortcut.ctrl || shortcut.alt || shortcut.shift || shortcut.meta;
}

/**
 * Decide whether a captured binding is one we will listen for. The reason is
 * shown to the person who pressed it, so it says what to do instead.
 */
export function validateVoiceShortcut(
  shortcut: VoiceShortcut,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): VoiceShortcutValidation {
  const kind = classify(shortcut);
  const label = voiceShortcutKeyLabel(shortcut);
  const modifiers = hasModifier(shortcut);
  const extraModifier = platform === "mac" ? "Cmd, Ctrl or Option" : "Ctrl or Alt";

  if (kind === "modifier") {
    return { ok: false, reason: "Hold the modifier and press a key with it." };
  }
  if (kind === "unknown") {
    return { ok: false, reason: "That key could not be identified. Try another." };
  }
  if (kind === "reserved") {
    return { ok: false, reason: `${label} already has a job in chat. Pick a function key or add ${extraModifier} to a letter.` };
  }

  if (!modifiers) {
    if (kind === "fkey" || kind === "standalone" || kind === "numpad") return { ok: true };
    return { ok: false, reason: `${label} on its own would fire while you type. Hold ${extraModifier} with it, or use a function key.` };
  }

  // Shift alone is how a capital letter or a symbol is typed, so it does not
  // count as a modifier for anything typeable.
  const onlyShift = shortcut.shift && !shortcut.ctrl && !shortcut.alt && !shortcut.meta;
  if (onlyShift && (kind === "letter" || kind === "digit" || kind === "punctuation")) {
    return { ok: false, reason: `Shift+${label} is how you type ${label}. Add ${extraModifier}.` };
  }

  if (shortcut.meta && platform !== "mac") {
    return { ok: false, reason: `The ${metaLabel(platform)} key belongs to the system. Use Ctrl or Alt instead.` };
  }

  const letter = kind === "letter" ? letterOf(shortcut) : null;
  const primary = platform === "mac" ? shortcut.meta : shortcut.ctrl;
  const primaryLabel = platform === "mac" ? "Cmd" : "Ctrl";
  const otherModifier = platform === "mac"
    ? shortcut.ctrl || shortcut.alt
    : shortcut.alt || shortcut.meta;

  if (letter && primary && !otherModifier) {
    if (!shortcut.shift && OWNED_PRIMARY_LETTERS.has(letter)) {
      return { ok: false, reason: `${primaryLabel}+${letter} belongs to the browser. Add Shift or ${platform === "mac" ? "Option" : "Alt"}.` };
    }
    if (shortcut.shift && OWNED_PRIMARY_SHIFT_LETTERS.has(letter)) {
      return { ok: false, reason: `${primaryLabel}+Shift+${letter} belongs to the browser. Try another letter.` };
    }
  }
  if (platform === "mac" && letter && shortcut.meta && !shortcut.ctrl && !shortcut.alt && !shortcut.shift
    && OWNED_MAC_META_LETTERS.has(letter)) {
    return { ok: false, reason: `Cmd+${letter} belongs to macOS. Add Shift or Option.` };
  }
  if (shortcut.alt && !shortcut.ctrl && !shortcut.meta && !shortcut.shift && shortcut.code === "F4" && platform === "windows") {
    return { ok: false, reason: "Alt+F4 closes the window. Try another key." };
  }

  return { ok: true };
}

/**
 * Does this keydown press the binding? Modifiers must match exactly, so
 * Ctrl+Shift+R does not fire on Ctrl+R. The physical key is compared first;
 * `key` is only consulted when one side has no code to compare.
 */
export function matchesVoiceShortcut(event: ShortcutKeyEvent, shortcut: VoiceShortcut): boolean {
  if ((event.ctrlKey === true) !== shortcut.ctrl) return false;
  if ((event.altKey === true) !== shortcut.alt) return false;
  if ((event.shiftKey === true) !== shortcut.shift) return false;
  if ((event.metaKey === true) !== shortcut.meta) return false;
  const code = event.code ?? "";
  if (code && shortcut.code) return code === shortcut.code;
  const key = event.key ?? "";
  if (!key || !shortcut.key) return false;
  return key.toLowerCase() === shortcut.key.toLowerCase();
}

/** True for anything with the persisted shape; used when reading settings back. */
export function isVoiceShortcut(value: unknown): value is VoiceShortcut {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.code === "string"
    && typeof candidate.key === "string"
    && (candidate.code.length > 0 || candidate.key.length > 0)
    && typeof candidate.ctrl === "boolean"
    && typeof candidate.alt === "boolean"
    && typeof candidate.shift === "boolean"
    && typeof candidate.meta === "boolean";
}

/** What one press does for a recorder in this phase: the mic click, then the send control. */
export type VoiceShortcutAction = "start" | "stop" | "ignore";

export function voiceShortcutActionForPhase(phase: string): VoiceShortcutAction {
  switch (phase) {
    case "idle":
    case "waiting":
      return "start";
    case "recording":
    case "paused":
    case "listening":
    case "recovered":
      return "stop";
    default:
      // "warming" is a start already in flight; "sending" must not be interrupted.
      return "ignore";
  }
}
