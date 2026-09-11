/**
 * Does this device type with an on-screen keyboard?
 *
 * The composer's keyboard handling -- dismiss the keyboard after a send, send
 * on the iOS keyboard-dismiss gesture -- used viewport width as its test
 * (`max-width: 768px`). Width answers "is the layout narrow", not "is there a
 * keyboard to dismiss", and a desktop can be narrow: a browser window pulled
 * thin, or the Easy Rider side panel. There, blurring after a send just stole
 * focus, so every message meant clicking back into the input -- and since the
 * bottom tab bar hides while the input is focused, it popped back up each time.
 * Worse, the send-on-blur path would send a half-typed draft the moment you
 * clicked the transcript.
 *
 * `pointer: coarse` asks the right question: is the PRIMARY pointer a finger.
 * A phone or tablet says yes. A desktop says no at any width, and so does a
 * touchscreen laptop, whose primary pointer is its trackpad or mouse and which
 * has a real keyboard.
 */
export function hasVirtualKeyboard(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(pointer: coarse)").matches;
}
