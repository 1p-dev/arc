/**
 * A list of files: a ChoicePicker with `displayStyle: "files"`, the files an agent prepared for the person to check
 * before they go (an email's attachments), drawn as Gmail's compose draws attachments: a chip per file with a file
 * icon, the name and the size, and a close button. Pressing a chip's name opens the file in a tab beside the chat
 * (the host's `OpenFileContext`); its × takes the file off the list, and Undo puts the last one back. Nothing here
 * adds a file: the options are the agent's, the canon refuses an own answer on a list of files, and the door takes a
 * kept list only of the offered paths, so the person asks the agent in the chat for another.
 *
 * The bound value is the kept list, in the options' order: what a press carries and the agent reads. A read-only or
 * answered card shows the files kept, each still opening, with no ×. Each chip is a list item holding two native
 * buttons, each a tab stop, the × named "Remove <name>"; when one is pressed, focus goes to the next file's ×, else
 * the previous one's, else Undo, and the change is said in a polite live region.
 *
 * A list that offers no files (an email with nothing attached) draws nothing at all, not even its label, whether open,
 * read only or answered, as Gmail shows no attachments row; it never holds a form back, and a press carries its empty
 * kept list.
 */
import { useContext, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { File as FileIcon, X } from "lucide-react";
import type { ChoicePickerProps } from "./ChoicePicker";
import { FieldShell } from "./field";
import { useFieldIds } from "./field-ids";
import { OpenFileContext } from "./file-opener";
import { useFormField } from "./form-context-b";
import { LiveRegion } from "./shared-b";
import { choiceOptions, failingChecks, weightStyle, type ChoiceOption, type ComponentProps } from "./types";

/**
 * A file's name as a chip draws it: the stem, which is cut in the middle of the name when there is no room, and the
 * extension (a dot and up to eight letters or digits), which never is, so "q3-summary-for-the-board….xlsx" still says
 * what kind of file it is.
 */
function splitName(name: string): { stem: string; ext: string } {
  const match = /^(.+?)(\.[A-Za-z0-9]{1,8})$/.exec(name);
  return match ? { stem: match[1], ext: match[2] } : { stem: name, ext: "" };
}

/** Where focus goes once the list has drawn again: a file's ×, by its path, or Undo. */
type FocusTarget = { remove: string } | "undo";

export function FileChips({
  id,
  label,
  description,
  required,
  options,
  value,
  min,
  checks,
  onChange,
  accessibility,
  weight,
  readOnly: hostReadOnly,
  density,
}: ComponentProps<ChoicePickerProps>) {
  const openFile = useContext(OpenFileContext);
  const failing = failingChecks(checks);
  const files = useMemo(() => choiceOptions(options), [options]);
  // The kept list, in the options' order; a card that seeded none (the canon refuses one) shows every file it offers.
  const kept = useMemo(() => {
    if (!Array.isArray(value)) return files.map((file) => file.value);
    const chosen = new Set(value);
    return files.filter((file) => chosen.has(file.value)).map((file) => file.value);
  }, [files, value]);
  const need = Math.max(required === true ? 1 : 0, typeof min === "number" && Number.isFinite(min) ? Math.floor(min) : 0);
  const form = useFormField(id, {
    getValue: () => kept,
    blocking: () => files.length > 0 && (kept.length < need || failing.length > 0),
    instant: false,
  });
  const ids = useFieldIds(description, failing, form.held);
  const undoLine = useId();
  const readOnly = hostReadOnly || form.locked;
  const shown = files.filter((file) => kept.includes(file.value));

  const [lastRemoved, setLastRemoved] = useState<ChoiceOption | null>(null);
  const [said, setSaid] = useState("");
  const removeButtons = useRef(new Map<string, HTMLButtonElement>());
  const undoButton = useRef<HTMLButtonElement>(null);
  const focusNext = useRef<FocusTarget | null>(null);
  useLayoutEffect(() => {
    const target = focusNext.current;
    if (!target) return;
    focusNext.current = null;
    (target === "undo" ? undoButton.current : removeButtons.current.get(target.remove))?.focus();
  });
  if (files.length === 0) return null;

  const emit = (next: string[]) => {
    onChange?.(next);
    form.changed();
  };
  const remove = (file: ChoiceOption) => {
    if (readOnly) return;
    const at = shown.findIndex((item) => item.value === file.value);
    const neighbour = shown[at + 1] ?? shown[at - 1];
    focusNext.current = neighbour ? { remove: neighbour.value } : "undo";
    setLastRemoved(file);
    setSaid(`Removed ${file.label}`);
    emit(kept.filter((path) => path !== file.value));
  };
  const restore = () => {
    if (readOnly || !lastRemoved) return;
    focusNext.current = { remove: lastRemoved.value };
    setSaid(`Put back ${lastRemoved.label}`);
    setLastRemoved(null);
    emit(files.map((file) => file.value).filter((path) => path === lastRemoved.value || kept.includes(path)));
  };

  // `answered`: read back under the answered field's own label, which carries no id to point at.
  const chips = (removable: boolean, answered = false) =>
    shown.length > 0 ? (
      <ul
        className="uc-files"
        aria-labelledby={label && !answered ? ids.label : undefined}
        aria-label={label ? undefined : accessibility?.label}
        aria-describedby={answered ? undefined : ids.describedBy}
      >
        {shown.map((file) => {
          // Drawn cut to fit, so the words read out are the whole name and size, said once.
          const { stem, ext } = splitName(file.label);
          const face = (
            <>
              <FileIcon className="uc-icon" data-size="sm" aria-hidden="true" />
              <span className="uc-file-name" aria-hidden="true">
                <span className="uc-file-stem">{stem}</span>
                {ext ? <span className="uc-file-ext">{ext}</span> : null}
              </span>
              {file.description ? (
                <span className="uc-file-size" aria-hidden="true">
                  {file.description}
                </span>
              ) : null}
              <span className="uc-sr">{file.description ? `${file.label}, ${file.description}` : file.label}</span>
            </>
          );
          return (
            <li key={file.value} className="uc-file" title={file.value}>
              {openFile ? (
                <button type="button" className="uc-file-open" onClick={() => openFile(file.value)}>
                  {face}
                </button>
              ) : (
                <span className="uc-file-open">{face}</span>
              )}
              {removable ? (
                <button
                  type="button"
                  className="uc-file-remove"
                  aria-label={`Remove ${file.label}`}
                  ref={(element) => {
                    if (element) removeButtons.current.set(file.value, element);
                    else removeButtons.current.delete(file.value);
                  }}
                  onClick={() => remove(file)}
                >
                  <X className="uc-icon" data-size="sm" aria-hidden="true" />
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
    ) : null;

  // Answered in a form: the files kept, read back in place of the field, still opening and never removable.
  const answer = form.answered ? (chips(false, true) ?? "") : undefined;
  const undo = !readOnly && lastRemoved && !kept.includes(lastRemoved.value) ? lastRemoved : null;

  return (
    <FieldShell view="ChoicePicker" ids={ids} label={label} description={description} required={required} failing={failing} held={form.held} answer={answer} density={density} as="group" fieldRef={form.ref}>
      <div style={weightStyle(weight)} data-display="files">
        {chips(!readOnly) ?? <p className="uc-files-none">No files</p>}
        {undo ? (
          <p className="uc-files-undo">
            <span id={undoLine} className="uc-files-undo-text">
              Removed {undo.label}
            </span>
            <button type="button" ref={undoButton} aria-describedby={undoLine} onClick={restore}>
              Undo
            </button>
          </p>
        ) : null}
        <LiveRegion text={readOnly ? "" : said} />
      </div>
    </FieldShell>
  );
}
