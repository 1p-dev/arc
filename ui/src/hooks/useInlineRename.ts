import { useCallback, useRef, useState } from "react";

// Inline rename controller for a list row (a chat title, a folder name).
//
// The subtle part is focus. Rename opens from a dropdown or context menu, and
// when that menu closes Radix restores focus to whatever was focused before it
// opened -- a fraction of a second AFTER the rename input has mounted and taken
// focus. The fresh input gets a spurious blur, and if blur commits, the box
// closes with the unchanged value before a single keystroke lands. To the user
// that reads as "rename does nothing" or "I have to click it five times".
//
// Layers: `onCloseAutoFocus` preventDefault on the menu (see RowActionsMenu) and
// autoFocus on the input handle the common case; the settling window below is
// the safety net for slow renders and native webviews.

const SETTLE_MS = 250;

export interface InlineRename<K> {
  /** The key currently being renamed, or null when idle. */
  editingKey: K | null;
  value: string;
  setValue: (v: string) => void;
  inputRef: React.RefObject<HTMLInputElement>;
  /** Open the editor for `key`, prefilled with `current` and text selected. */
  begin: (key: K, current: string) => void;
  /** Commit the trimmed value (only if non-empty and changed) and close. */
  commit: () => void;
  cancel: () => void;
  /** Wire to the input's onBlur; swallows the menu-close focus steal. */
  onBlur: () => void;
  /** Wire to the input's onKeyDown; Enter commits, Escape cancels. */
  onKeyDown: (e: React.KeyboardEvent) => void;
}

/**
 * @param onCommit Called with (key, trimmedValue) when a rename is confirmed
 *                 with a non-empty value that differs from the one the box
 *                 opened with. Persist there. Opening the box and clicking
 *                 away is not a rename (#754): saving the shown title back
 *                 marked a generated title as the operator's own.
 */
export function useInlineRename<K = string>(onCommit: (key: K, value: string) => void): InlineRename<K> {
  const [editingKey, setEditingKey] = useState<K | null>(null);
  const [value, setValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const startedAtRef = useRef(0);
  const initialRef = useRef("");
  // Enter commits then unmounts the input, whose blur fires a second commit.
  const committedRef = useRef(false);

  const begin = useCallback((key: K, current: string) => {
    committedRef.current = false;
    startedAtRef.current = Date.now();
    initialRef.current = current.trim();
    setEditingKey(key);
    setValue(current);
    setTimeout(() => inputRef.current?.select(), 50);
  }, []);

  const commit = useCallback(() => {
    if (committedRef.current) {
      setEditingKey(null);
      return;
    }
    const trimmed = value.trim();
    if (editingKey != null && trimmed && trimmed !== initialRef.current) {
      committedRef.current = true;
      onCommit(editingKey, trimmed);
    }
    setEditingKey(null);
  }, [editingKey, value, onCommit]);

  const cancel = useCallback(() => {
    committedRef.current = true;
    setEditingKey(null);
  }, []);

  const onBlur = useCallback(() => {
    if (Date.now() - startedAtRef.current < SETTLE_MS) {
      setTimeout(() => inputRef.current?.focus(), 0);
      return;
    }
    commit();
  }, [commit]);

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter") commit();
      else if (e.key === "Escape") cancel();
    },
    [commit, cancel],
  );

  return { editingKey, value, setValue, inputRef, begin, commit, cancel, onBlur, onKeyDown };
}
