/**
 * A secret of several lines, as a vault field in TextField's long shape takes it (the canon's `VaultField.variant`
 * `longText`): a private key, a certificate, a credential file. A one-line password input drops the line breaks of what
 * is pasted into it, so a PEM key reached the vault with its BEGIN and END lines run into its body; this field takes
 * the text by paste or from a chosen file instead, keeps it byte for byte, and shows only what `secretTextSummary`
 * says about it. Pure apart from `readSecretFile`, which reads a file with FileReader.
 */

/** The most a pasted or chosen secret may be, in UTF-8 bytes; a key, a certificate chain or a credential file is far smaller. */
export const SECRET_TEXT_MAX_BYTES = 256 * 1024;

/** Why a pasted text or a chosen file was not taken: nothing in it, over the cap, not text, or the file would not read. */
export type SecretTextRefusal = "empty" | "too_large" | "not_text" | "unreadable";

export type SecretTextRead = { ok: true; text: string } | { ok: false; reason: SecretTextRefusal };

/** C0 controls other than tab, line feed and carriage return, and DEL: what no key, certificate or JSON file holds. */
// eslint-disable-next-line no-control-regex -- the control characters are what this refuses
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
/** A surrogate with no partner: no text holds one, and UTF-8 cannot carry it, so the capture would turn it into U+FFFD. */
const LONE_SURROGATE_RE = /\p{Cs}/u;

/** Is this text one the field may hold, exactly as it is? Nothing is trimmed or rewritten: what passes is what goes. */
export function checkSecretText(text: string): SecretTextRead {
  if (text.trim() === "") return { ok: false, reason: "empty" };
  // UTF-8 takes at least one byte per UTF-16 unit, so a text longer than the cap is over it without encoding it.
  if (text.length > SECRET_TEXT_MAX_BYTES || new TextEncoder().encode(text).length > SECRET_TEXT_MAX_BYTES) return { ok: false, reason: "too_large" };
  if (CONTROL_RE.test(text) || LONE_SURROGATE_RE.test(text)) return { ok: false, reason: "not_text" };
  return { ok: true, text };
}

/** A file's bytes as text: UTF-8 or refused, a byte-order mark kept, every line ending as it is in the file. */
export function decodeSecretBytes(bytes: Uint8Array): SecretTextRead {
  if (bytes.length > SECRET_TEXT_MAX_BYTES) return { ok: false, reason: "too_large" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { ok: false, reason: "not_text" };
  }
  return checkSecretText(text);
}

/** Read a chosen file; one over the cap is refused on its size, before a byte of it is read. */
export function readSecretFile(file: Blob): Promise<SecretTextRead> {
  if (file.size > SECRET_TEXT_MAX_BYTES) return Promise.resolve({ ok: false, reason: "too_large" });
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (result === null || typeof result === "string") return resolve({ ok: false, reason: "unreadable" });
      const bytes = new Uint8Array(result);
      const read = decodeSecretBytes(bytes);
      // The decoded text is a copy: the file's bytes are zeroed rather than left in the heap until it is collected.
      bytes.fill(0);
      resolve(read);
    };
    reader.onerror = () => resolve({ ok: false, reason: "unreadable" });
    reader.readAsArrayBuffer(file);
  });
}

/** What the field shows in place of the text: its lines, its characters, and a PEM file's type, nothing else of it. */
export type SecretTextSummary = { lines: number; characters: number; pemType?: string };

/**
 * The type on a PEM file's first line (RFC 7468: "PRIVATE KEY", "CERTIFICATE", "RSA PRIVATE KEY"), when the text opens
 * with one: capitals and digits in at most six words, so nothing but a type can come out of the text this way.
 */
const PEM_TYPE_RE = /^\uFEFF?[\t\n\r ]*-----BEGIN ([A-Z0-9]{1,16}(?: [A-Z0-9]{1,16}){0,5})-----(?:\r\n|\r|\n|$)/;

export function secretTextSummary(text: string): SecretTextSummary {
  let characters = 0;
  let breaks = 0;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    // A surrogate pair is one character; a line ending of CR then LF is one line break.
    if (unit >= 0xdc00 && unit <= 0xdfff && i > 0 && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff) continue;
    characters += 1;
    if (unit === 0x0a ? text.charCodeAt(i - 1) !== 0x0d : unit === 0x0d) breaks += 1;
  }
  const last = text.charCodeAt(text.length - 1);
  const lines = text.length === 0 ? 0 : breaks + (last === 0x0a || last === 0x0d ? 0 : 1);
  const pemType = PEM_TYPE_RE.exec(text)?.[1];
  return pemType ? { lines, characters, pemType } : { lines, characters };
}

/** The summary in words: "PRIVATE KEY · 28 lines · 1,704 characters", in the reader's own figures. */
export function describeSecretText(summary: SecretTextSummary): string {
  const figures = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
  const lines = `${figures.format(summary.lines)} ${summary.lines === 1 ? "line" : "lines"}`;
  const characters = `${figures.format(summary.characters)} ${summary.characters === 1 ? "character" : "characters"}`;
  return [summary.pemType, lines, characters].filter(Boolean).join(" · ");
}

/** What a refusal says on the field. */
export function secretTextRefusalMessage(reason: SecretTextRefusal): string {
  switch (reason) {
    case "empty":
      return "That holds nothing to save.";
    case "too_large":
      return `That is more than ${SECRET_TEXT_MAX_BYTES / 1024} KB, which no key or credential file needs.`;
    case "not_text":
      return "That is not text. Choose the key, certificate or credential file as text, such as a .pem or .json file.";
    case "unreadable":
      return "The file could not be read. Choose it again.";
  }
}

/**
 * Holds a taken secret in a private field, so no prop, state, attribute or developer panel lists it: the field draws
 * the summary, and the text leaves only through `take`, once, on the form's submit.
 */
export class SecretTextHold {
  #text = "";

  put(text: string): void {
    this.#text = text;
  }

  take(): string {
    const text = this.#text;
    this.#text = "";
    return text;
  }

  clear(): void {
    this.#text = "";
  }

  get held(): boolean {
    return this.#text !== "";
  }
}
