/**
 * Does this device type with an on-screen keyboard?
 *
 * The composer puts the keyboard away after a send. (It also used to send the
 * draft on the iOS keyboard-dismiss gesture; since 2026-09-25 a blur never
 * sends, #756.) Its test used to be the viewport width
 * (`max-width: 768px`). Width answers "is the layout narrow", not "is there a
 * keyboard to dismiss", and a desktop can be narrow: a browser window pulled
 * thin, or the Easy Rider side panel. There, blurring after a send just stole
 * focus, so every message meant clicking back into the input -- and since the
 * bottom tab bar hides while the input is focused, it popped back up each time.
 * Worse, the send-on-blur path would send a half-typed draft the moment you
 * clicked the transcript.
 *
 * `pointer: coarse` asks whether the PRIMARY pointer is a finger, and a phone
 * or tablet says yes. It is not enough on its own: a touchscreen or convertible
 * laptop can report a finger as primary while a mouse or trackpad is in use,
 * and on 0.3.246 one such desktop sent every half-typed draft the moment the
 * operator clicked away to copy something (#756). So a device with ANY fine
 * pointer attached has a real keyboard and no on-screen one to dismiss.
 */
export function hasVirtualKeyboard(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(pointer: coarse)").matches
    && !window.matchMedia("(any-pointer: fine)").matches;
}
