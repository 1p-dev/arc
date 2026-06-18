import { useEffect, useState } from "react";

function isTextEntry(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = ((el as HTMLInputElement).type || "text").toLowerCase();
    return !["button", "submit", "reset", "checkbox", "radio", "range", "file", "color", "image", "hidden"].includes(
      type,
    );
  }
  return (el as HTMLElement).isContentEditable === true;
}

/**
 * True while a text input / textarea / contenteditable is focused -- i.e. while
 * the on-screen keyboard is open on a touch device.
 *
 * Focus is the reliable, environment-independent signal. A visualViewport
 * height check does NOT work here: the host moves content up by shrinking the
 * layout viewport (window.innerHeight) along with the visual viewport, so the
 * gap between them stays ~0 and the keyboard is never detected. A focused text
 * field, by contrast, always means the keyboard is up on a phone.
 *
 * Desktop focuses text fields without opening a keyboard, so this returns true
 * there too -- gate on `useIsMobile()` at the call site.
 */
export function useKeyboardOpen(): boolean {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const sync = () => setOpen(isTextEntry(document.activeElement));
    sync();
    const onFocusIn = sync;
    const onFocusOut = () => {
      // focusout fires before the next focusin, so defer a tick: this keeps the
      // keyboard "open" when focus moves straight from one text field to
      // another (activeElement is still a text entry), and closes it only when
      // focus actually leaves all of them.
      window.setTimeout(sync, 0);
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, []);

  return open;
}
