import mime from "mime";
import { isModelMime, modelMimeForName } from "./model-formats";

// Extensions the mime library maps to null or to application/* -- we want text/*.
export const CODE_EXT_OVERRIDES: Record<string, string> = {
  // Shell / batch
  bash: "text/x-shellscript", zsh: "text/x-shellscript", fish: "text/x-shellscript",
  csh: "text/x-shellscript", ksh: "text/x-shellscript",
  bat: "text/x-batch", cmd: "text/x-batch",
  ps1: "text/x-powershell", psm1: "text/x-powershell", psd1: "text/x-powershell",
  // Languages the lib returns null or application/*
  py: "text/x-python", pyw: "text/x-python", pyi: "text/x-python",
  cs: "text/x-csharp",
  hpp: "text/x-c++hdr", hxx: "text/x-c++hdr",
  cxx: "text/x-c++src", cc: "text/x-c++src",
  rb: "text/x-ruby",
  rs: "text/x-rustsrc",
  go: "text/x-go",
  swift: "text/x-swift",
  kt: "text/x-kotlin", kts: "text/x-kotlin",
  scala: "text/x-scala",
  groovy: "text/x-groovy", gradle: "text/x-gradle",
  zig: "text/x-zig", nim: "text/x-nim",
  r: "text/x-r",
  jl: "text/x-julia",
  ex: "text/x-elixir", exs: "text/x-elixir",
  erl: "text/x-erlang", hrl: "text/x-erlang",
  clj: "text/x-clojure", cljs: "text/x-clojure", cljc: "text/x-clojure",
  lisp: "text/x-lisp", el: "text/x-lisp", scm: "text/x-lisp", rkt: "text/x-lisp",
  hs: "text/x-haskell", lhs: "text/x-haskell",
  ml: "text/x-ocaml", mli: "text/x-ocaml",
  fs: "text/x-fsharp", fsi: "text/x-fsharp", fsx: "text/x-fsharp",
  vue: "text/x-vue", svelte: "text/x-svelte",
  ts: "text/x-typescript", mts: "text/x-typescript", cts: "text/x-typescript", tsx: "text/x-typescript",
  // Data / config
  // JSON with comments reads in the JSON viewer, as it did in the file tab before the tab took this table.
  jsonc: "application/json", json5: "application/json",
  toml: "text/x-toml",
  env: "text/x-dotenv",
  cfg: "text/x-ini", conf: "text/x-ini",
  proto: "text/x-protobuf",
  graphql: "text/x-graphql", gql: "text/x-graphql",
  // DevOps
  cmake: "text/x-cmake",
  tf: "text/x-terraform", hcl: "text/x-terraform",
  nix: "text/x-nix",
  // Docs
  rst: "text/x-rst",
  tex: "text/x-tex",
  adoc: "text/x-asciidoc",
};

/** Infer MIME type, preferring our code and 3D model overrides then falling back to the mime library. */
export function inferMimeType(fileName: string): string {
  const ext = fileName.split(".").pop()?.toLowerCase();
  if (ext && CODE_EXT_OVERRIDES[ext]) return CODE_EXT_OVERRIDES[ext];
  const model = modelMimeForName(fileName);
  if (model) return model;
  // Also check bare filename (e.g. "Makefile", "Dockerfile")
  const base = (fileName.split("/").pop() ?? fileName).toLowerCase();
  if (CODE_EXT_OVERRIDES[base]) return CODE_EXT_OVERRIDES[base];
  return mime.getType(fileName) ?? "application/octet-stream";
}

export function isPowerPointMime(mimeType: string): boolean {
  const mimeTypeBase = mimeType.split(";")[0].trim().toLowerCase();
  return (
    mimeTypeBase === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    mimeTypeBase === "application/vnd.ms-powerpoint"
  );
}

/**
 * True for text-like MIME types. Where a file's bytes are at hand, they decide whether it is text
 * (`decodeDownloadedFile`); the MIME decides only before they arrive, and for text UTF-8 cannot read.
 */
export function isTextMime(mimeType: string): boolean {
  const m = mimeType.split(";")[0].trim().toLowerCase();
  return (
    m.startsWith("text/") ||
    m === "application/json" ||
    m === "application/javascript" ||
    m === "application/typescript" ||
    m === "application/xml" ||
    m === "application/x-sh" ||
    m === "application/x-httpd-php" ||
    m === "application/sql" ||
    m === "application/x-perl" ||
    m === "application/toml" ||
    m === "application/x-tex" ||
    m === "application/yaml" ||
    m === "application/x-yaml"
  );
}

/** How far into a file a NUL byte marks it as binary: the first chunk, as git and grep judge it. */
const BINARY_SNIFF_BYTES = 8000;

/** The largest text file the tab offers to edit; a bigger one is shown read-only (the editors redraw it per keystroke). */
export const MAX_EDITABLE_TEXT_BYTES = 4 * 1024 * 1024;

/**
 * Formats a dedicated viewer draws from the file's bytes: they keep that viewer even when the bytes are text (an
 * `.xls` that is really an HTML table, an empty `.docx`), and are never edited as text.
 */
function hasBinaryViewer(mimeType: string): boolean {
  const m = mimeType.split(";")[0].trim().toLowerCase();
  return (
    m.startsWith("image/") ||
    m.startsWith("audio/") ||
    m.startsWith("video/") ||
    m === "application/pdf" ||
    m === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    m === "application/vnd.ms-excel" ||
    m === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    m === "application/msword" ||
    isPowerPointMime(m) ||
    isModelMime(m)
  );
}

/** The bytes of a workspace download, which arrive as base64. */
export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** How many bytes a base64 body (or a base64 data: URL) holds, without decoding it. */
export function base64ByteLength(content: string): number | undefined {
  const b64 = content.startsWith("data:") ? content.slice(content.indexOf(",") + 1) : content;
  if (!b64) return undefined;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/** Excel and the Windows editors write UTF-16 with a byte-order mark; read as UTF-8 it is a file of interleaved NULs. */
function utf16Encoding(bytes: Uint8Array): "utf-16le" | "utf-16be" | null {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return null;
}

function hasNulNearStart(bytes: Uint8Array): boolean {
  return bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

/** How a text file's bytes were written, so a save writes the edited text back the same way. */
export interface TextFileFormat {
  encoding: "utf-8" | "utf-16le" | "utf-16be";
  /** It began with a byte-order mark (always so for UTF-16, which is only recognised by one). */
  bom: boolean;
  /** Every line ends in CR LF. A text box hands back LF only, so the save puts the CRs back. */
  crlf: boolean;
}

/**
 * The text in these bytes and how they were written, or null when they are not text that survives a save: a NUL in
 * the first chunk, or bytes that are not valid UTF-8. UTF-16 with its byte-order mark is text too. The mark itself
 * is not part of the text; the format remembers it.
 */
export function readTextBytes(bytes: Uint8Array): { text: string; format: TextFileFormat } | null {
  const utf16 = utf16Encoding(bytes);
  if (!utf16 && hasNulNearStart(bytes)) return null;
  let text: string;
  try {
    text = new TextDecoder(utf16 ?? "utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  // Decoded, UTF-16 text has no NULs of its own; one here is a binary file (or UTF-32) that happens to start with a mark.
  if (utf16 && text.slice(0, BINARY_SNIFF_BYTES).includes("\u0000")) return null;
  const bom = utf16 !== null || (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf);
  const crlf = text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
  return { text, format: { encoding: utf16 ?? "utf-8", bom, crlf } };
}

/** The edited text as the file's own bytes (base64, for the workspace write): its encoding, its mark, its line ends. */
export function encodeTextFile(text: string, format: TextFileFormat): string {
  const body = format.crlf ? text.replace(/\r?\n/g, "\r\n") : text;
  if (format.encoding === "utf-8") {
    const encoded = new TextEncoder().encode(body);
    if (!format.bom) return bytesToBase64(encoded);
    const withMark = new Uint8Array(encoded.length + 3);
    withMark.set([0xef, 0xbb, 0xbf]);
    withMark.set(encoded, 3);
    return bytesToBase64(withMark);
  }
  const little = format.encoding === "utf-16le";
  const bytes = new Uint8Array(2 + body.length * 2);
  bytes.set(little ? [0xff, 0xfe] : [0xfe, 0xff]);
  for (let i = 0; i < body.length; i += 1) {
    const unit = body.charCodeAt(i);
    bytes[2 + i * 2] = little ? unit & 0xff : unit >> 8;
    bytes[3 + i * 2] = little ? unit >> 8 : unit & 0xff;
  }
  return bytesToBase64(bytes);
}

/** Decode text whatever it holds, marking what UTF-8 cannot read with U+FFFD: for showing it, never for saving it. */
export function decodeTextLossy(bytes: Uint8Array): string {
  return new TextDecoder(utf16Encoding(bytes) ?? "utf-8").decode(bytes);
}

/** A downloaded workspace file, ready for the viewers and the editor. */
export interface DecodedFile {
  /** The decoded text when the file is shown as text, else the base64 the binary viewers read. */
  content: string;
  /** The MIME to show it by: the one given, or `text/plain` for text that came with no text MIME (a Dockerfile). */
  mimeType: string;
  /** Set when the text may be edited: it was read whole, and a save writes it back in this format. */
  format: TextFileFormat | null;
}

/**
 * Read a download by its bytes, not its name (operator, 2026-10-16: "it should be able to edit any text based
 * files"). Bytes that are text are editable text whatever the server called them, so a Dockerfile, a Makefile or a
 * lock file opens in the editor. A format with a viewer of its own keeps it. A file under a text MIME that is not
 * clean text (an old 8-bit encoding, a stray NUL, a `.ts` that is really video) is shown as text but not edited,
 * since a save would rewrite what could not be read; so is text over `MAX_EDITABLE_TEXT_BYTES`.
 */
export function decodeDownloadedFile(contentBase64: string, mimeType: string): DecodedFile {
  const bytes = base64ToBytes(contentBase64);
  const textMime = isTextMime(mimeType);
  if (hasBinaryViewer(mimeType)) return { content: contentBase64, mimeType, format: null };
  const read = readTextBytes(bytes);
  if (read) {
    const format = bytes.length <= MAX_EDITABLE_TEXT_BYTES ? read.format : null;
    return { content: read.text, mimeType: textMime ? mimeType : "text/plain", format };
  }
  if (textMime) return { content: decodeTextLossy(bytes), mimeType, format: null };
  return { content: contentBase64, mimeType, format: null };
}
