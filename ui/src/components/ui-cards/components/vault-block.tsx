/**
 * The control of a vault field in TextField's long shape (VaultField `variant: "longText"`, secret-text.ts): a secret
 * of several lines, such as a private key, a certificate or a credential file, taken by paste, by a drop or from a
 * chosen file, and never drawn. Once taken, the field shows only its summary ("PRIVATE KEY · 28 lines · 1,704
 * characters") and Clear; the text itself sits in a `SecretTextHold` until the form's submit takes it, through the
 * `take` this hands the field (`bind`).
 *
 * The paste target is a real textarea, so the keyboard's paste, the context menu's Paste and a phone's long-press
 * Paste all reach it, but it never holds a character: a paste or a drop is read from the event and cancelled, typing is
 * cancelled before it lands (and says that typing is off here), and the element's value is held empty by React. No
 * attribute, no state and no text node carries the secret, before or after a render. A pasted secret is still on the
 * clipboard, which a page cannot clear, so the field says so; a chosen file is the exact copy, and the field says that
 * too, since a clipboard may rewrite line endings.
 *
 * VaultField loads this module on its own, the first time it draws a field in the long shape, so the cards chunk does
 * not carry it for every card (its 75 KB gate, host/gates/measure-chunk.mjs).
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { ChromeIcon } from "./icons";
import {
  checkSecretText,
  describeSecretText,
  readSecretFile,
  secretTextRefusalMessage,
  secretTextSummary,
  SecretTextHold,
  type SecretTextRead,
  type SecretTextSummary,
} from "./secret-text";

type VaultBlockProps = {
  /** The textarea's id, which the field's label is for. */
  inputId: string;
  /** The field's label, which names the summary once a secret is taken. */
  labelId: string;
  /** Hands the field the one way the secret leaves: `take`, which empties the hold; null once the block is gone. */
  bind: (take: (() => string) | null) => void;
  disabled: boolean;
  placeholder?: string;
  describedBy: string;
  required?: boolean;
  invalid?: boolean;
  /** Says whether the field now holds a secret (taken, or cleared). */
  onHeld: (held: boolean) => void;
};

/** A typed character, a line break or a dropped text arriving by the browser's own hand: none may land in the target. */
function refuseInput(event: Event): boolean {
  event.preventDefault();
  const type = (event as InputEvent).inputType ?? "";
  return type.startsWith("insert") && type !== "insertFromPaste" && type !== "insertFromDrop";
}

export default function VaultBlock({ inputId, labelId, bind, disabled, placeholder, describedBy, required, invalid, onHeld }: VaultBlockProps) {
  // One hold for the block's life, so a re-render keeps what was taken.
  const [hold] = useState(() => new SecretTextHold());
  const [summary, setSummary] = useState<SecretTextSummary | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [typed, setTyped] = useState(false);
  // Taken from the clipboard's text, which still holds it: the field says so, since it cannot clear the clipboard.
  const [onClipboard, setOnClipboard] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const target = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const clearButton = useRef<HTMLButtonElement>(null);
  // The latest paste, drop or choice wins; one that resolves after it, or after the field is gone, is dropped.
  const reads = useRef(0);
  const live = useRef(true);
  const focusNext = useRef<"clear" | "target" | null>(null);
  const summaryId = useId();
  const showing = summary === null;

  useEffect(() => {
    live.current = true;
    bind(() => hold.take());
    return () => {
      live.current = false;
      bind(null);
      hold.clear();
    };
  }, [bind, hold]);

  useEffect(() => {
    const el = target.current;
    if (!el) return;
    const onBeforeInput = (event: Event) => {
      if (refuseInput(event)) setTyped(true);
    };
    el.addEventListener("beforeinput", onBeforeInput);
    return () => el.removeEventListener("beforeinput", onBeforeInput);
  }, [showing]);

  // In the commit that draws the summary or the target. As a passive effect, the first draw's run could still be waiting
  // when a paste arrived: React ran it before drawing the summary, and it used up the request with no Clear to focus.
  useLayoutEffect(() => {
    const next = focusNext.current;
    focusNext.current = null;
    if (next === "clear") clearButton.current?.focus();
    if (next === "target") target.current?.focus();
  }, [summary]);

  const accept = (read: SecretTextRead, seq: number, clipboard = false) => {
    if (!live.current || seq !== reads.current) return;
    if (read.ok === false) {
      setRefusal(secretTextRefusalMessage(read.reason));
      return;
    }
    hold.put(read.text);
    const active = document.activeElement;
    // Focus that was on the target or Choose file (both about to go) moves to Clear, which the summary describes.
    if (!active || active === document.body || root.current?.contains(active)) focusNext.current = "clear";
    setSummary(secretTextSummary(read.text));
    setRefusal(null);
    setTyped(false);
    setOnClipboard(clipboard);
    onHeld(true);
  };

  const takeFile = (file: File | undefined) => {
    if (!file || disabled) return;
    const seq = ++reads.current;
    void readSecretFile(file).then((read) => accept(read, seq));
  };

  const takeTransfer = (transfer: DataTransfer | null, clipboard: boolean) => {
    if (!transfer || disabled) return;
    const file = transfer.files?.[0];
    if (file) takeFile(file);
    else accept(checkSecretText(transfer.getData("text/plain")), ++reads.current, clipboard);
  };

  const clear = () => {
    reads.current += 1;
    hold.clear();
    focusNext.current = "target";
    setSummary(null);
    setRefusal(null);
    onHeld(false);
  };

  return (
    <div
      ref={root}
      className="uc-vault-block"
      onDragOver={(event: DragEvent) => {
        if (!disabled) event.preventDefault();
      }}
      onDrop={(event: DragEvent) => {
        event.preventDefault();
        takeTransfer(event.dataTransfer, false);
      }}
    >
      {summary ? (
        <div className="uc-vault-held" role="group" aria-labelledby={labelId}>
          <ChromeIcon name="file-text" size="sm" />
          <span className="uc-vault-held-text uc-tnum" id={summaryId}>
            {describeSecretText(summary)}
          </span>
          <button ref={clearButton} type="button" className="uc-chip" data-variant="ghost" disabled={disabled} aria-disabled={disabled ? "true" : undefined} aria-describedby={summaryId} onClick={clear}>
            <ChromeIcon name="x" size="sm" />
            <span>Clear</span>
          </button>
        </div>
      ) : null}
      {summary && onClipboard ? (
        <div className="uc-vault-pick">
          <span>Your clipboard still holds it: copy something else over it once it is saved.</span>
        </div>
      ) : null}
      {summary ? null : (
        <>
          <textarea
            ref={target}
            id={inputId}
            className="uc-input uc-vault-paste"
            rows={3}
            value=""
            // Held empty: anything an input method slips past the cancelled input is put back by React at once.
            onChange={() => setTyped(true)}
            onPaste={(event: ClipboardEvent<HTMLTextAreaElement>) => {
              event.preventDefault();
              takeTransfer(event.clipboardData, true);
            }}
            placeholder={placeholder ?? "Paste it here, or choose its file"}
            disabled={disabled}
            inputMode="none"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            data-1p-ignore="true"
            data-lpignore="true"
            data-bwignore="true"
            aria-describedby={describedBy}
            aria-required={required ? "true" : undefined}
            aria-invalid={invalid ? "true" : undefined}
          />
          <div className="uc-vault-pick">
            <input
              ref={picker}
              type="file"
              hidden
              disabled={disabled}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                // Let go of the file at once: the element keeps no handle on it once read.
                event.currentTarget.value = "";
                takeFile(file);
              }}
            />
            <button type="button" className="uc-chip" disabled={disabled} aria-disabled={disabled ? "true" : undefined} onClick={() => picker.current?.click()}>
              <ChromeIcon name="file-text" size="sm" />
              <span>Choose file</span>
            </button>
            {disabled ? null : <span>{typed ? "Typing is off here: paste it or choose its file." : "Choose the file for an exact copy, or drop it here."}</span>}
          </div>
        </>
      )}
      {refusal ? (
        <span className="uc-field-check" role="alert">
          <ChromeIcon name="circle-alert" size="sm" />
          <span>{refusal}</span>
        </span>
      ) : null}
    </div>
  );
}
