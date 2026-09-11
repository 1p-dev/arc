/**
 * Window keydown subscription for the voice note shortcut.
 *
 * Desktop only: a phone has no keyboard to bind, and a tablet without a fine
 * pointer is treated the same way. The press is ignored while a dialog is
 * open and while focus sits in an editable element outside the composer, so
 * typing in a rename box never opens the microphone. Inside the composer's
 * own textarea the chord still fires, which is the point of having one.
 *
 * The decision of what a press means for the recorder (start, stop, nothing)
 * stays with the composer, which owns the recorder phase.
 */

import { useEffect, useRef } from "react";

import { useIsMobile } from "@/hooks/use-mobile";
import { matchesVoiceShortcut, type VoiceShortcut } from "@/lib/voice-shortcut";

export interface UseVoiceShortcutOptions {
  /** The binding to listen for. Null means the feature is off. */
  shortcut: VoiceShortcut | null;
  /** Called once per press that passes the scope rules. */
  onTrigger: () => void;
  /**
   * Editable elements the chord may fire from. The composer passes its own
   * form so its textarea qualifies; every other input, textarea, select and
   * contenteditable swallows the press.
   */
  isAllowedEditable?: (element: Element) => boolean;
}

/** A keyboard is only assumed where there is a mouse or trackpad to go with it. */
export function hasFinePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(any-pointer: fine)").matches
      || window.matchMedia("(hover: hover)").matches;
  } catch {
    return false;
  }
}

/** Whether the shortcut can apply on this device: desktop viewport and a fine pointer. */
export function useVoiceShortcutSupported(): boolean {
  const isMobile = useIsMobile();
  return !isMobile && hasFinePointer();
}

export function isEditableElement(element: Element | null): boolean {
  if (!element) return false;
  if (element instanceof HTMLTextAreaElement) return true;
  if (element instanceof HTMLSelectElement) return true;
  if (element instanceof HTMLInputElement) {
    return !["button", "submit", "reset", "checkbox", "radio", "file", "range", "color", "image"]
      .includes(element.type);
  }
  return (element as HTMLElement).isContentEditable === true;
}

/** An open dialog owns the keyboard: Radix marks its content with the role, and so do the hand-rolled modals. */
export function isDialogOpen(root: Document = document): boolean {
  return root.querySelector('[role="dialog"], [role="alertdialog"]') !== null;
}

export function useVoiceShortcut({ shortcut, onTrigger, isAllowedEditable }: UseVoiceShortcutOptions): void {
  const supported = useVoiceShortcutSupported();
  const onTriggerRef = useRef(onTrigger);
  onTriggerRef.current = onTrigger;
  const isAllowedEditableRef = useRef(isAllowedEditable);
  isAllowedEditableRef.current = isAllowedEditable;

  useEffect(() => {
    if (!supported || !shortcut) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.isComposing || event.defaultPrevented) return;
      if (!matchesVoiceShortcut(event, shortcut)) return;
      if (isDialogOpen(document)) return;
      const active = document.activeElement;
      if (isEditableElement(active) && !(active && isAllowedEditableRef.current?.(active))) return;
      event.preventDefault();
      onTriggerRef.current();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [supported, shortcut]);
}
