// The export-time token scan.
//
// A backup made without "Include secrets" must hold no credential. The packers
// redact what they know is secret (`redact.ts` by key name, the secret target
// registry by config path, `isSecretPath` by file name, the census by store),
// and this is the backstop for what none of them knows about: every text entry
// the archive writer appends is scanned for a credential's own shape.
//
// What a hit does depends on whose data it is (ruled 2026-09-30):
// - A system store, a store the runtime writes that the `instance` packer
//   carries (under `instance/`: the config, the JSON stores, row dumps): the
//   export fails, naming the entry. A store that starts holding secrets is
//   caught the first time it is backed up, rather than found later in a
//   customer's download.
// - The customer's own content, everything else (workspace files, uploads,
//   transcripts after the chat packer's redaction, all of a selective export,
//   and files of the `instance` stores the census marks `customerContent`:
//   hosted sites, and the vendored packages of installed plugins and hooks,
//   ruled 2026-10-01): a warning naming the entry, and the export goes on. It
//   is their own file going to their own computer, and a false positive must
//   never block a backup; a minified site bundle is full of strings shaped
//   like keys. The warnings reach the `export.ready` audit entry and
//   `backup.export.status` (`ExportWarning`).
//
// An `instance` entry is the customer's own only when the packer vouches for
// the very file it read (`AppendOptions.customerContent`: opened without a
// link, the file it listed, with no other name, inside the store) AND its name
// is in such a store; anything else under `instance/` is a system store. And a
// file is scanned as the archive takes it, from the one handle it is read
// from, so it cannot change between the scan and the copy. A system store's
// hit fails the part there and then, so the part holding it is never
// finalised or offered.
//
// A vendored package (a folder under `node_modules` with a `package.json`) is
// listed once, and a package never takes the place of another finding in the
// capped list; anything else under `node_modules` is listed per file.
//
// The shapes are the logs' own dictionary (`TOKEN_SHAPE_PATTERNS` in
// `logging/redact.ts`), so what the logs would mask is exactly what a
// secrets-off backup flags. The consequence differs, though: a masked log line
// costs nothing, a refused backup costs the operator a decision. So a match
// counts only when it also looks random (letters and digits mixed), which is
// what keeps `fold_root_path` or `re_authenticate_session` in a workspace file
// from reading as a Fold or Resend key; and a match written as an environment
// variable's name (`FOLD_TOKEN_G1`) is a name, not a key. A PEM block counts only when it holds
// a private key (`PRIVATE KEY` in its label, an encrypted one included), unless
// it is the logs' own redacted form: a certificate or a public key is not a
// secret, so the scan reads a filtered view of the dictionary, whose own PEM
// entry masks any label in the logs (ruled 2026-09-30).
//
// The scan's view also adds shapes the logs' dictionary does not hold
// (`SCAN_ONLY_TOKEN_SPECS`): GitHub OAuth, user and app tokens, Google OAuth
// access and refresh tokens, Stripe live keys, Hugging Face and GitLab tokens,
// age identities, and Slack and Discord webhook URLs, whose path is the
// credential. A bare run of hex (a git commit) is never a shape: every shape
// needs its prefix.
//
// What the scan does not do: it reads every text entry whatever its format, so
// YAML, INI and TOML files are scanned for these shapes, but only JSON is
// redacted by key name; and it skips binary entries (a NUL in the first bytes).
// The credential files that come in those formats, binary key stores included,
// are kept out by name instead (`isSecretPath` in `pack-files.ts`), and the
// stores that hold them by the census.

import { createReadStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import {
  CASE_SENSITIVE_TOKEN_SHAPE_PATTERNS,
  getDefaultRedactPatterns,
  isMaskedToken,
  redactSensitiveText,
  TOKEN_SHAPE_PATTERNS,
  toRedactPatternString,
} from "../logging/redact.js";
import { isCustomerContentArchivePath, resolveCensusPathOwner } from "./census.js";
import { EXPORT_WARNINGS_LISTED, INSTANCE_ARCHIVE_PATHS, censusKey, type ExportWarning } from "./full-contracts.js";
import { ZipPartWriter, type AppendOptions, type ZipPartWriterOptions } from "./zip-stream.js";

/** Bytes read from a file per scan step. */
const SCAN_CHUNK_BYTES = 1024 * 1024;
/** Characters carried from one step to the next, longer than any shape but a PEM block, which fits too. */
const SCAN_OVERLAP_CHARS = 16 * 1024;
/** A NUL in the first bytes makes an entry binary: images, archives, database files. */
const BINARY_SNIFF_BYTES = 8 * 1024;

/** Where the `instance` entity's entries live. */
const INSTANCE_PREFIX = `${INSTANCE_ARCHIVE_PATHS.primary.split("/")[0]}/`;

/**
 * True for an entry of a system store the `instance` packer carries, where a
 * credential's shape fails the export: everything under `instance/` but a file
 * the packer vouched for (`customerContent: "verified"`) whose name is in a
 * store the census marks as the customer's own (`isCustomerContentArchivePath`).
 */
export function isSystemStoreEntry(archivePath: string, customerContent?: AppendOptions["customerContent"]): boolean {
  return (
    archivePath.startsWith(INSTANCE_PREFIX) &&
    !(customerContent === "verified" && isCustomerContentArchivePath(archivePath))
  );
}

/** Warnings of one store a writer keeps by name; past it, it counts them. */
const WARNINGS_KEPT_PER_STORE = 2_000;

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function warningAt(kind: ExportWarning["kind"], archivePath: string): ExportWarning {
  return { kind, archivePath, group: warningGroupOf(archivePath) };
}

const INSTANCE_ROOT_NAMES: ReadonlySet<string> = new Set(["state", "home", "cfg"]);

/**
 * The store a warned entry belongs to, for grouping the list: an `instance`
 * entry's census store (`path:state:canvas`, `table:1p.db:engram_runs`),
 * else the archive's first two folders (`agents/main`, `workspaces/<id>`).
 */
export function warningGroupOf(archivePath: string): string {
  const segments = archivePath.split("/");
  if (segments[0] !== "instance") {
    return segments.length > 2 ? `${segments[0]}/${segments[1]}` : (segments[0] ?? "");
  }
  const at = segments[1] === "secrets" ? 2 : 1;
  const kind = segments[at];
  if (kind === "rows" && segments.length > at + 2) {
    return `table:${segments[at + 1]}:${segments[at + 2].replace(/\.jsonl$/, "")}`;
  }
  const root = segments[at + 1];
  const path = segments.slice(at + 2).join("/");
  if ((kind === "files" || kind === "databases") && root && INSTANCE_ROOT_NAMES.has(root) && path) {
    const entry = resolveCensusPathOwner([{ root: root as "state" | "home" | "cfg", path }]);
    return entry ? censusKey(entry.store) : `path:${root}:${segments[at + 2]}`;
  }
  return "instance";
}

/**
 * The folder an entry would be a vendored package's file in
 * (`…/node_modules/<name>/` or `…/node_modules/@scope/<name>/`), at the first
 * `node_modules` followed by a name that is not a dot-folder (`.bin`,
 * `.cache`, `.pnpm` are never packages, so pnpm's store finds the package
 * inside it), or null. Only a folder the archive holds a `package.json` for is
 * a package (`ObservedZipPartWriter`); anything else is reported per file.
 */
export function vendoredPackageOf(archivePath: string): string | null {
  const segments = archivePath.split("/");
  for (let at = segments.indexOf("node_modules"); at >= 0; at = segments.indexOf("node_modules", at + 1)) {
    const name = segments[at + 1];
    if (!name || name.startsWith(".")) {
      continue;
    }
    const scoped = name.startsWith("@");
    if (scoped && (!segments[at + 2] || segments[at + 2].startsWith("."))) {
      continue;
    }
    const end = at + (scoped ? 3 : 2);
    return end < segments.length ? `${segments.slice(0, end).join("/")}/` : null;
  }
  return null;
}

/**
 * The export refused an entry that holds text shaped like a credential. The
 * message names the entry and its store; a reader without `operator.admin` is
 * shown the store alone (`readerText`, reader-view.ts), which reads these
 * words, so they change together.
 */
export class TokenShapeError extends Error {
  readonly group: string;

  constructor(readonly archivePath: string) {
    const group = warningGroupOf(archivePath);
    super(
      `backup: ${archivePath} (in ${group}) holds text shaped like a credential, and this backup does not include secrets. ` +
        `Tick "Include secrets" to carry it encrypted, or remove it and try again.`,
    );
    this.group = group;
    this.name = "TokenShapeError";
  }
}

/**
 * A private key's PEM block: `PRIVATE KEY` in the label (`RSA PRIVATE KEY`,
 * `OPENSSH PRIVATE KEY`, `ENCRYPTED PRIVATE KEY`, `PGP PRIVATE KEY BLOCK`).
 */
const PRIVATE_KEY_PEM_BLOCK = String.raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]+?-----END [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----`;

/**
 * Credential shapes the scan looks for beyond the logs' dictionary. The token
 * is the last group, as in the dictionary, so a mask is recognised and an
 * identifier that only starts like one (no digit) is not a hit.
 */
const SCAN_ONLY_TOKEN_SPECS: readonly { source: string; caseSensitive?: boolean }[] = [
  // GitHub OAuth, user-to-server, server-to-server and refresh tokens.
  { source: String.raw`\b(gh[ousr]_[A-Za-z0-9]{20,})\b`, caseSensitive: true },
  // Google OAuth access tokens and refresh tokens.
  { source: String.raw`\b(ya29\.[A-Za-z0-9_-]{20,})`, caseSensitive: true },
  { source: String.raw`\b(1//0[A-Za-z0-9_-]{20,})` },
  // Stripe live secret and restricted keys.
  { source: String.raw`\b((?:sk|rk)_live_[A-Za-z0-9]{16,})\b`, caseSensitive: true },
  // Hugging Face access tokens and GitLab personal access tokens.
  { source: String.raw`\b(hf_[A-Za-z0-9]{30,})\b`, caseSensitive: true },
  { source: String.raw`\b(glpat-[A-Za-z0-9_-]{20,})\b`, caseSensitive: true },
  // An age identity (a private key).
  { source: String.raw`\b(AGE-SECRET-KEY-1[0-9A-Z]{50,})\b`, caseSensitive: true },
  // Webhook URLs whose path is the credential.
  { source: String.raw`hooks\.slack\.com/(?:services|workflows|triggers)/([A-Za-z0-9_/-]{20,})` },
  { source: String.raw`discord(?:app)?\.com/api/webhooks/(\d{5,}/[A-Za-z0-9_-]{20,})` },
];

let compiledPatterns: RegExp[] | null = null;

/**
 * The shared dictionary, compiled with the flags the logs use, with its PEM
 * entry (any label) narrowed to a private key's block, plus the scan's own shapes.
 */
function tokenShapePatterns(): RegExp[] {
  compiledPatterns ??= [
    ...TOKEN_SHAPE_PATTERNS.filter((source) => !source.startsWith("-----BEGIN ")).map(
      (source) => new RegExp(source, CASE_SENSITIVE_TOKEN_SHAPE_PATTERNS.has(source) ? "g" : "gi"),
    ),
    new RegExp(PRIVATE_KEY_PEM_BLOCK, "gi"),
    ...SCAN_ONLY_TOKEN_SPECS.map((entry) => new RegExp(entry.source, entry.caseSensitive ? "g" : "gi")),
  ];
  return compiledPatterns;
}

function isRedactedPemBlock(block: string): boolean {
  const lines = block.split(/\r?\n/).filter((line) => line.trim() !== "");
  return lines.length === 3 && lines[1].trim() === "…redacted…";
}

/** Letters and digits mixed: the difference between a key and an identifier that merely starts like one. */
function looksRandom(token: string): boolean {
  return /[0-9]/.test(token) && /[A-Za-z]/.test(token);
}

/**
 * Written the way an environment variable is named: capitals and digits in
 * words joined by underscores (`FOLD_TOKEN_G1`). Fixed-case prefixes match
 * case-sensitively, while the Fold key shape (`fold_` and eight more) still
 * matches without regard to case, so it also matches such a NAME wherever a
 * config or a store mentions it: a key of `env.vars`, a `${FOLD_TOKEN_G1}`
 * reference. Every prefix the dictionary knows is issued in lower case or
 * carries no underscore, so a real key is never written like this.
 */
function isEnvironmentVariableName(token: string): boolean {
  return /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(token);
}

/** True when `text` holds a credential-shaped string the export must refuse. */
export function hasTokenShape(text: string): boolean {
  for (const pattern of tokenShapePatterns()) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const whole = match[0];
      if (whole.startsWith("-----BEGIN ")) {
        if (!isRedactedPemBlock(whole)) {
          return true;
        }
        continue;
      }
      const token = match
        .slice(1)
        .filter((group): group is string => typeof group === "string" && group.length > 0)
        .at(-1);
      const candidate = token ?? whole;
      if (!isMaskedToken(candidate) && looksRandom(candidate) && !isEnvironmentVariableName(candidate)) {
        return true;
      }
    }
  }
  return false;
}

let maskPatterns: string[] | null = null;

/**
 * `text` with every credential shape the scan knows masked the way the logs
 * mask theirs: the logs' own patterns, plus the scan's own shapes. For values a
 * packer carries masked rather than refused (database rows and snapshots).
 */
export function maskTokenShapesInText(text: string): string {
  maskPatterns ??= [
    ...getDefaultRedactPatterns(),
    ...SCAN_ONLY_TOKEN_SPECS.map((entry) => toRedactPatternString(entry.source, entry.caseSensitive === true)),
  ];
  return redactSensitiveText(text, { mode: "tools", patterns: maskPatterns });
}

/** A NUL byte near the start marks an entry as binary, which the scan skips. */
export function isBinaryPrefix(prefix: Buffer): boolean {
  return prefix.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

/** True when an in-memory entry is text holding a credential's shape. */
export function dataHasTokenShape(data: Buffer | string): boolean {
  if (Buffer.isBuffer(data)) {
    if (isBinaryPrefix(data)) {
      return false;
    }
    data = data.toString("utf8");
  }
  return hasTokenShape(data);
}

/** Scans one in-memory entry; throws `TokenShapeError` naming it. */
export function assertNoTokenShape(archivePath: string, data: Buffer | string): void {
  if (dataHasTokenShape(data)) {
    throw new TokenShapeError(archivePath);
  }
}

/**
 * The scan over a stream of bytes, a chunk at a time, carrying an overlap so
 * a shape that straddles two chunks is still seen. A NUL in the first bytes
 * makes the stream binary, which is not scanned.
 */
export class TokenShapeScanner {
  readonly #decoder = new StringDecoder("utf8");
  #carry = "";
  #first = true;
  #binary = false;
  #hit = false;

  /** True once a credential's shape has been seen. */
  get hit(): boolean {
    return this.#hit;
  }

  write(chunk: Buffer): void {
    if (this.#hit || this.#binary) {
      return;
    }
    if (this.#first) {
      this.#first = false;
      if (isBinaryPrefix(chunk)) {
        this.#binary = true;
        return;
      }
    }
    const text = this.#carry + this.#decoder.write(chunk);
    if (hasTokenShape(text)) {
      this.#hit = true;
      return;
    }
    this.#carry = text.slice(-SCAN_OVERLAP_CHARS);
  }

  /** Ends the stream; true when a credential's shape was seen anywhere in it. */
  end(): boolean {
    if (!this.#hit && !this.#binary) {
      const rest = this.#decoder.end();
      this.#hit = rest ? hasTokenShape(this.#carry + rest) : false;
    }
    return this.#hit;
  }
}

/**
 * True when a file on disk is text holding a credential's shape. Read in
 * bounded steps (`TokenShapeScanner`); binary files are skipped.
 */
export async function fileHasTokenShape(sourcePath: string): Promise<boolean> {
  const scanner = new TokenShapeScanner();
  for await (const chunk of createReadStream(sourcePath, { highWaterMark: SCAN_CHUNK_BYTES })) {
    scanner.write(chunk as Buffer);
    if (scanner.hit) {
      return true;
    }
  }
  return scanner.end();
}

/** Scans one file from disk; throws `TokenShapeError` naming it. */
export async function assertFileHasNoTokenShape(sourcePath: string, archivePath: string): Promise<void> {
  if (await fileHasTokenShape(sourcePath)) {
    throw new TokenShapeError(archivePath);
  }
}

/**
 * The archive writer an export uses: the zip part writer, plus the token scan
 * on every text entry when secrets are not included (a system store's hit
 * fails the export, the customer's own content is listed as a warning).
 */
export class ObservedZipPartWriter extends ZipPartWriter {
  readonly #scanForTokenShapes: boolean;

  constructor(options: ZipPartWriterOptions & { scanForTokenShapes: boolean }) {
    super(options);
    this.#scanForTokenShapes = options.scanForTokenShapes;
  }

  /**
   * Every warning, grouped by the store it belongs to (`warningGroupOf`),
   * then by path: what `backup.export.notes` pages through. A vendored package
   * is one warning, named by its folder; anything else under `node_modules`
   * is one per file.
   */
  get allWarnings(): ExportWarning[] {
    const warnings: ExportWarning[] = [...this.#found.values()].flatMap((kept) => kept.listed);
    for (const [folder, hits] of this.#candidates) {
      if (this.#packages.has(folder)) {
        warnings.push(warningAt("tokenShape", folder));
      } else {
        warnings.push(...hits.listed.map((archivePath) => warningAt("tokenShape", archivePath)));
      }
    }
    return warnings.toSorted((a, b) => compareText(a.group, b.group) || compareText(a.archivePath, b.archivePath));
  }

  /**
   * The first `EXPORT_WARNINGS_LISTED` warnings, for the status and the audit:
   * every finding outside a vendored package first, then each package, so
   * packages never crowd another finding out.
   */
  get warnings(): ExportWarning[] {
    const all = this.allWarnings;
    const isPackage = (warning: ExportWarning): boolean => warning.archivePath.endsWith("/");
    return [...all.filter((warning) => !isPackage(warning)), ...all.filter(isPackage)].slice(0, EXPORT_WARNINGS_LISTED);
  }

  /** How many warnings there were in all, listed or not, a vendored package counted once. */
  get warningCount(): number {
    let count = 0;
    for (const kept of this.#found.values()) {
      count += kept.count;
    }
    for (const [folder, hits] of this.#candidates) {
      count += this.#packages.has(folder) ? 1 : hits.count;
    }
    return count;
  }

  /**
   * Findings outside any folder that could be a package, and every masked
   * store, by store: the first `WARNINGS_KEPT_PER_STORE` of each by name, every
   * one counted. A store with thousands never crowds another out of the list.
   */
  readonly #found = new Map<string, { listed: ExportWarning[]; count: number }>();
  /** Findings in folders that may be vendored packages, by folder, until the archive says which are. */
  readonly #candidates = new Map<string, { listed: string[]; count: number }>();
  /** Folders the archive holds a `package.json` for: real packages. */
  readonly #packages = new Set<string>();

  /** A `package.json` appended at a vendored folder's top makes that folder a package. */
  #notePackage(name: string): void {
    const folder = vendoredPackageOf(name);
    if (folder && name === `${folder}package.json`) {
      this.#packages.add(folder);
    }
  }

  #keep(warning: ExportWarning): void {
    const kept = this.#found.get(warning.group) ?? { listed: [], count: 0 };
    kept.count += 1;
    if (kept.listed.length < WARNINGS_KEPT_PER_STORE) {
      kept.listed.push(warning);
    }
    this.#found.set(warning.group, kept);
  }

  #warn(archivePath: string): void {
    const folder = vendoredPackageOf(archivePath);
    if (!folder) {
      this.#keep(warningAt("tokenShape", archivePath));
      return;
    }
    const hits = this.#candidates.get(folder) ?? { listed: [], count: 0 };
    hits.count += 1;
    if (hits.listed.length < WARNINGS_KEPT_PER_STORE) {
      hits.listed.push(archivePath);
    }
    this.#candidates.set(folder, hits);
  }

  #onTokenShape(archivePath: string, customerContent?: AppendOptions["customerContent"]): void {
    if (isSystemStoreEntry(archivePath, customerContent)) {
      throw new TokenShapeError(archivePath);
    }
    this.#warn(archivePath);
  }

  /**
   * A row dump or database snapshot whose credential-shaped values were
   * masked before it was written (ruled 2026-09-30): it carries no such value,
   * and is listed as masked (`kind: "masked"`), so the masking is never silent.
   */
  noteMaskedStore(archivePath: string): void {
    this.#keep(warningAt("masked", archivePath));
  }

  override async append(name: string, data: Buffer | string, options: AppendOptions = {}): Promise<void> {
    this.#notePackage(name);
    if (this.#scanForTokenShapes && dataHasTokenShape(data)) {
      this.#onTokenShape(name, options.customerContent);
    }
    await super.append(name, data, options);
  }

  /**
   * A file is scanned as the archive takes it, from the handle it is read
   * from: what is scanned is what is carried. A system store's hit fails the
   * part before the entry ends; the customer's own is listed once it has.
   */
  override async appendHandle(
    handle: FileHandle,
    size: number,
    name: string,
    options: AppendOptions = {},
  ): Promise<void> {
    this.#notePackage(name);
    if (!this.#scanForTokenShapes) {
      await super.appendHandle(handle, size, name, options);
      return;
    }
    const scanner = new TokenShapeScanner();
    const system = isSystemStoreEntry(name, options.customerContent);
    await super.appendHandle(handle, size, name, {
      ...options,
      onChunk: (chunk) => {
        options.onChunk?.(chunk);
        scanner.write(chunk);
        if (system && scanner.hit) {
          throw new TokenShapeError(name);
        }
      },
      onEnd: () => {
        options.onEnd?.();
        if (scanner.end() && system) {
          throw new TokenShapeError(name);
        }
      },
    });
    if (scanner.hit) {
      this.#onTokenShape(name, options.customerContent);
    }
  }
}
