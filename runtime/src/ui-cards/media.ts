/**
 * Pictures and sounds in cards (seam S10 in private-repo/1p/plans/ui-cards/details/build-seams.md, with
 * its 2026-10-08 amendment; MEDIA.md "Stage 1, the lean approach";
 * DECISIONS 23).
 *
 * In the stored spec `Image.url`, `AudioPlayer.url`, a choice card's
 * `image` and a Mark's `image` (its logo) are strings or bindings. A bound value in the data model names what
 * is shown in one of four ways:
 *
 *   "https://..."              a picture on the web, which the browser loads itself
 *   { src: "https://..." }     the same as a handle (what web_search and web_fetch hand out)
 *   { workspace: "<path>" }    a file in the card session's project workspace
 *   { avatar: "<agent id>" }   that agent's current face
 *
 * `checkMediaSource` is the one check of one value, pure. `checkCardMedia`
 * runs it over every value a card can draw, at `ui_show`, so a bad value is
 * refused before it is stored. `resolveCardMedia` runs when a record leaves
 * through `ui.cards.get` and `ui.cards.list`: each handle becomes the https
 * URL `resolveMediaUrl` builds on the instance's own routes (the avatar route,
 * and the workspace-file route signed for the reader's own device, exactly as
 * the browser signs it), and a value that cannot be drawn becomes null, which
 * the card shows as its placeholder. The result is a copy, answered to one
 * read and never stored, so a signed URL never reaches the table or the
 * transcript.
 *
 * What stays outside this lean path, by the operator's ruling: copying or
 * re-encoding pictures, a byte-size cap (the browser fetches a web picture
 * itself), and privacy (a site sees its picture being loaded, as it does for
 * a picture in chat Markdown under `img-src https:`).
 */

import { createHmac } from "node:crypto";
import { COMPONENTS, type ComponentSpec, LIMITS } from "../canon/a2ui-chat-catalogue.mjs";
import { isValidAgentId, normalizeAgentId } from "../routing/session-key.js";
import { signedFileLinkMessage } from "../workspaces/signed-file-link.js";
import type { CardRecord, CardSpec, LocatedError } from "./types.js";

export type MediaKind = "image" | "audio";

/** One media value after `checkMediaSource`, normalised. */
export type MediaSource = { src: string } | { workspace: string } | { avatar: string };

export type MediaCheck = { ok: true; source: MediaSource } | { ok: false; message: string; hint?: string };

export const MEDIA_LIMITS = Object.freeze({
  /** Pictures and sounds one card may draw: one per item of the longest list a card may hold. */
  maxPerCard: LIMITS.maxListItems,
  /** The canon's own cap on `Image.url`. */
  maxUrlChars: COMPONENTS.Image.props.url?.max ?? 2048,
  maxPathChars: 512,
  /** A choice card's `alt`, as the canon caps it. */
  maxAltChars: LIMITS.maxLabelChars,
});

/** The avatar route (`gateway/player-one-http/routes.ts`): `/__avatars__/<agent id>`, read without sign-in. */
export const AVATAR_ROUTE = "/__avatars__";

/** The workspace file route (`gateway/player-one-http/handler.ts`), read with a signed query. */
export const WORKSPACE_FILE_ROUTE = "/__jobs__/workspace-file";

/**
 * A signature stays the same for a week and is valid for two, as the browser
 * makes it (`GatewayClient.signedUrl`, `ui/src/gateway/client.ts`), so a card
 * read again within the week gets the same URL and the browser's cached copy.
 * The route allows at most two windows ahead (`SIGNED_URL_MAX_FUTURE_SECONDS`).
 */
export const SIGNED_URL_WINDOW_SECONDS = 7 * 24 * 60 * 60;

/** What the workspace route serves as an image or an audio type (`WORKSPACE_MIME`), never SVG. */
const WORKSPACE_EXTENSIONS: Readonly<Record<MediaKind, readonly string[]>> = Object.freeze({
  image: Object.freeze([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico"]),
  audio: Object.freeze([".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".flac", ".weba"]),
});

/** Names that only mean something on a local network. A single label (`router`) is one too. */
const LOCAL_SUFFIXES = Object.freeze([
  "localhost",
  "localdomain",
  "local",
  "internal",
  "lan",
  "home.arpa",
  // Never delegated, and used on private networks.
  "corp",
  "home",
  "intranet",
  "private",
]);

/**
 * Whitespace, control, zero-width and direction characters: never in an address the browser loads. The direction
 * isolates (U+2066 to U+2069) joined the overrides when a card began to show file names (file chips): an isolate
 * turns a name's end round on screen as an override does.
 */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const HIDDEN_CHARS = /[\s\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/u;
/** Control, zero-width and direction characters, which no file or path name carries. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const HIDDEN_IN_NAME = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/u;
const DOTTED_IPV4 = /^\d+\.\d+\.\d+\.\d+$/;
const SVG_NAME = /\.svgz?$/i;
const SVG_HINT = /(^|[^a-z0-9])svgz?$|image\/svg/i;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function noun(kind: MediaKind): string {
  return kind === "image" ? "a picture" : "a sound";
}

function refuse(message: string, hint?: string): { ok: false; message: string; hint?: string } {
  return hint ? { ok: false, message, hint } : { ok: false, message };
}

function isLocalName(host: string): boolean {
  return !host.includes(".") || LOCAL_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/** Does the last path segment, or any query name or value, say SVG? */
function hintsSvg(url: URL, decodedPath: string): boolean {
  const last = decodedPath.split("/").filter(Boolean).at(-1) ?? "";
  if (SVG_NAME.test(last.split(";")[0] ?? "")) {
    return true;
  }
  for (const [name, value] of url.searchParams) {
    if (SVG_HINT.test(name) || SVG_HINT.test(value)) {
      return true;
    }
  }
  return false;
}

function schemeHint(value: string): string | undefined {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value)?.[1]?.toLowerCase();
  if (scheme === "http") {
    return "Use the https:// address of the same file.";
  }
  if (scheme === "data" || scheme === "blob" || scheme === "file") {
    return 'Save the file in the workspace and pass { "workspace": "<path>" }.';
  }
  if (scheme === "workspace") {
    return 'Pass the path after the workspace: { "workspace": "media/photo.png" }.';
  }
  if (!scheme && /^[^/:]+\/|^[^/:]+\.[a-z0-9]{2,5}$/i.test(value)) {
    return `A file in the workspace is { "workspace": "${value}" }.`;
  }
  return undefined;
}

function checkWebAddress(raw: string, kind: MediaKind): MediaCheck {
  const value = raw.trim();
  if (!value) {
    return refuse(`${noun(kind)} needs an address`);
  }
  if (value.length > MEDIA_LIMITS.maxUrlChars) {
    return refuse(`the address is ${value.length} characters; the limit is ${MEDIA_LIMITS.maxUrlChars}`);
  }
  if (HIDDEN_CHARS.test(value)) {
    return refuse("the address carries a space or a hidden character", "Percent-encode a space as %20.");
  }
  if (!/^https:\/\//i.test(value)) {
    return refuse(`${noun(kind)} loads from an https:// address only`, schemeHint(value));
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return refuse("the address does not parse");
  }
  if (url.protocol !== "https:") {
    return refuse(`${noun(kind)} loads from an https:// address only`);
  }
  if (url.username || url.password) {
    return refuse("the address carries a user name or password");
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) {
    return refuse("the address has no host");
  }
  // The URL parser has already turned every IPv4 spelling (0x7f.1,
  // 2130706433, 127.1) into dotted decimal, and keeps IPv6 in brackets.
  if (host.startsWith("[") || DOTTED_IPV4.test(host)) {
    return refuse("the address is a raw IP", "Use the site's own name.");
  }
  if (isLocalName(host)) {
    return refuse("the address names a machine on a local network, not a public site");
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    return refuse("the address has broken %-encoding");
  }
  if (HIDDEN_IN_NAME.test(decodedPath)) {
    return refuse("the address carries a hidden character");
  }
  if (hintsSvg(url, decodedPath)) {
    return refuse(`${noun(kind)} is never an SVG`, "Use a PNG, JPEG, WebP or GIF.");
  }
  if (url.href.length > MEDIA_LIMITS.maxUrlChars) {
    return refuse(
      `the address is ${url.href.length} characters once encoded; the limit is ${MEDIA_LIMITS.maxUrlChars}`,
    );
  }
  return { ok: true, source: { src: url.href } };
}

/** A path relative to a card session's workspace, read under the one rule; or why it is refused. */
export type WorkspacePathCheck = { ok: true; path: string } | { ok: false; message: string; hint?: string };

/**
 * The one rule for a path relative to the card session's workspace, whatever the card does with the file: a picture
 * or a sound here, a file the person may open or take off a list (`file-chips-check.ts`). Pure. Refuses an empty or
 * over-long path, an address, an absolute or home path, a backslash, a hidden, control or direction character,
 * %-encoding (so an encoded or double-encoded step out reads as written), an empty segment, `.` and `..`, and a hidden
 * file or folder (`.env`, `.git`, `.ssh`); returns the path with any leading `./` taken off. `addressHint` says what
 * to write instead of an address, which differs by what the path is for.
 */
export function checkWorkspaceRelativePath(
  raw: string,
  addressHint: (value: string) => string | undefined = () => undefined,
): WorkspacePathCheck {
  let value = raw.trim();
  while (value.startsWith("./")) {
    value = value.slice(2);
  }
  if (!value) {
    return refuse("a workspace file needs a path");
  }
  if (value.length > MEDIA_LIMITS.maxPathChars) {
    return refuse(`the path is ${value.length} characters; the limit is ${MEDIA_LIMITS.maxPathChars}`);
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return refuse("a workspace file is a path inside the workspace, not an address", addressHint(value));
  }
  if (value.startsWith("/") || value.startsWith("~")) {
    return refuse(
      "the path must be relative to the workspace",
      'Write it as the workspace tools do: "media/photo.png".',
    );
  }
  if (HIDDEN_IN_NAME.test(value) || value.includes("\\")) {
    return refuse("the path carries a backslash or a hidden character");
  }
  if (/%[0-9a-f]{2}/i.test(value)) {
    return refuse("the path is %-encoded", "Write the path as the file is named.");
  }
  const segments = value.split("/");
  for (const segment of segments) {
    if (!segment) {
      return refuse("the path has an empty segment");
    }
    if (segment === "." || segment === "..") {
      return refuse("the path may not step out of its folder");
    }
    if (segment.startsWith(".")) {
      return refuse("the path names a hidden file or folder");
    }
  }
  return { ok: true, path: value };
}

function checkWorkspacePath(raw: string, kind: MediaKind): MediaCheck {
  const checked = checkWorkspaceRelativePath(raw, schemeHint);
  if (!checked.ok) {
    return checked;
  }
  const value = checked.path;
  const name = value.split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot).toLowerCase() : "";
  if (SVG_NAME.test(extension)) {
    return refuse(`${noun(kind)} is never an SVG`, "Use a PNG, JPEG, WebP or GIF.");
  }
  const allowed = WORKSPACE_EXTENSIONS[kind];
  if (!allowed.includes(extension)) {
    return refuse(`${noun(kind)} from the workspace is a ${allowed.join(", ")} file`);
  }
  return { ok: true, source: { workspace: value } };
}

function checkAvatar(raw: string, kind: MediaKind): MediaCheck {
  if (kind !== "image") {
    return refuse("an agent's face is a picture, not a sound");
  }
  const value = raw.trim();
  if (!isValidAgentId(value)) {
    return refuse("that is not an agent id", 'An agent id is letters, digits, - and _: { "avatar": "main" }.');
  }
  return { ok: true, source: { avatar: normalizeAgentId(value) } };
}

/**
 * The one check of one media value: an https address (as a string or
 * `{ src }`), `{ workspace: "<relative path>" }` or `{ avatar: "<agent id>" }`.
 * Pure. Refuses every scheme but https, raw IPs and local names, credentials
 * in an address, hidden characters, SVG (by name, by query, or %-encoded), a
 * path that is absolute, steps out or names a hidden file, a workspace file
 * of the wrong type, and a malformed agent id; returns the value normalised.
 */
export function checkMediaSource(value: unknown, opts: { kind: MediaKind } = { kind: "image" }): MediaCheck {
  const kind = opts.kind;
  if (typeof value === "string") {
    return checkWebAddress(value, kind);
  }
  if (!isPlainObject(value)) {
    return refuse(`${noun(kind)} is an https:// address, { "workspace": "<path>" } or { "avatar": "<agent id>" }`);
  }
  const keys = Object.keys(value);
  if (keys.length !== 1) {
    return refuse("a media handle has exactly one key: src, workspace or avatar");
  }
  const key = keys[0];
  const inner = value[key];
  if (key !== "src" && key !== "workspace" && key !== "avatar") {
    return refuse(
      `a media handle has no "${key}"`,
      key === "url" || key === "href" ? 'Name it "src".' : "Use src, workspace or avatar.",
    );
  }
  if (typeof inner !== "string") {
    return refuse(`${key} must be a string`);
  }
  if (key === "src") {
    return checkWebAddress(inner, kind);
  }
  return key === "workspace" ? checkWorkspacePath(inner, kind) : checkAvatar(inner, kind);
}

/** Alt text from an item's title, when the item gives none: one line, capped. */
export function altFrom(title: unknown): string | undefined {
  if (typeof title !== "string") {
    return undefined;
  }
  const text = title
    // eslint-disable-next-line no-control-regex -- control characters become spaces
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) {
    return undefined;
  }
  return text.length > MEDIA_LIMITS.maxAltChars
    ? `${text.slice(0, MEDIA_LIMITS.maxAltChars - 1).trimEnd()}\u2026`
    : text;
}

// ── Building the URL ───────────────────────────────────────────────────────

/** What one read knows: where the instance is, which workspace the card's session works in, and the reader's key. */
export type MediaContext = {
  /** The instance's public https origin. Without one only web addresses resolve. */
  origin: string | null;
  /** The card session's project workspace: the one the workspace tools default to. */
  workspaceId: string | null;
  /** The reader's paired device and its operator token, which signs a workspace-file read. */
  signer: { deviceId: string; token: string } | null;
  /** Unix seconds. */
  nowSeconds: number;
};

const NO_CONTEXT: MediaContext = Object.freeze({ origin: null, workspaceId: null, signer: null, nowSeconds: 0 });

function httpsOrigin(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * The query the workspace route accepts for one file: the reader's device
 * signs `<expires>:<workspaceId>:<path>` (`signedFileLinkMessage`, no preview
 * grant) with its operator token, as the browser does, so revoking the device
 * ends the URL.
 */
export function signWorkspaceFileQuery(params: {
  workspaceId: string;
  path: string;
  signer: { deviceId: string; token: string };
  nowSeconds: number;
}): string {
  const windowStart = Math.floor(params.nowSeconds / SIGNED_URL_WINDOW_SECONDS) * SIGNED_URL_WINDOW_SECONDS;
  const expires = windowStart + SIGNED_URL_WINDOW_SECONDS * 2;
  const sig = createHmac("sha256", params.signer.token)
    .update(signedFileLinkMessage({ expires, workspaceId: params.workspaceId, path: params.path }))
    .digest("hex");
  return new URLSearchParams({
    workspaceId: params.workspaceId,
    path: params.path,
    expires: String(expires),
    deviceId: params.signer.deviceId,
    sig,
  }).toString();
}

/**
 * The https URL the browser loads for one media value, or null when it cannot
 * be drawn (refused, no public origin, no workspace for the session, or a
 * reader with no device key). Built at each read; never stored.
 */
export function resolveMediaUrl(value: unknown, ctx: MediaContext, kind: MediaKind = "image"): string | null {
  const checked = checkMediaSource(value, { kind });
  if (!checked.ok) {
    return null;
  }
  const source = checked.source;
  if ("src" in source) {
    return source.src;
  }
  const origin = httpsOrigin(ctx.origin);
  if (!origin) {
    return null;
  }
  if ("avatar" in source) {
    return `${origin}${AVATAR_ROUTE}/${encodeURIComponent(source.avatar)}`;
  }
  if (!ctx.workspaceId || !ctx.signer) {
    return null;
  }
  const query = signWorkspaceFileQuery({
    workspaceId: ctx.workspaceId,
    path: source.workspace,
    signer: ctx.signer,
    nowSeconds: ctx.nowSeconds,
  });
  return `${origin}${WORKSPACE_FILE_ROUTE}?${query}`;
}

// ── Walking a card ─────────────────────────────────────────────────────────

type MediaSlot =
  /** A value in the data model, at a JSON pointer; `option` is the choice card record holding it. */
  | { in: "data"; pointer: string; kind: MediaKind; option?: string }
  /** A literal in the spec. */
  | { in: "spec"; at: string; kind: MediaKind; value: string };

function bindingPath(value: unknown): string | undefined {
  if (!isPlainObject(value) || "componentId" in value) {
    return undefined;
  }
  return typeof value.path === "string" && value.path ? value.path : undefined;
}

/** A binding path made absolute against the scope of a template child's item, as the canon resolves it. */
function absolute(path: string, scope: string): string {
  return path.startsWith("/") ? path : `${scope}/${path}`;
}

function unescapeSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

function readPointer(data: unknown, pointer: string): unknown {
  let current = data;
  for (const raw of pointer.split("/").slice(1)) {
    const segment = unescapeSegment(raw);
    if (Array.isArray(current)) {
      const index = Number(segment);
      current = Number.isInteger(index) && index >= 0 ? current[index] : undefined;
    } else if (isPlainObject(current)) {
      current = Object.prototype.hasOwnProperty.call(current, segment) ? current[segment] : undefined;
    } else {
      return undefined;
    }
  }
  return current;
}

function writePointer(data: Record<string, unknown>, pointer: string, value: unknown): void {
  const segments = pointer.split("/").slice(1).map(unescapeSegment);
  const last = segments.pop();
  if (last === undefined || segments.some((segment) => PROTOTYPE_KEYS.has(segment)) || PROTOTYPE_KEYS.has(last)) {
    return;
  }
  let current: unknown = data;
  for (const segment of segments) {
    current = Array.isArray(current) ? current[Number(segment)] : isPlainObject(current) ? current[segment] : undefined;
  }
  if (Array.isArray(current)) {
    current[Number(last)] = value;
  } else if (isPlainObject(current)) {
    current[last] = value;
  }
}

/**
 * Every place a card can draw a picture or a sound, found the way the
 * renderer reaches them: from `root` down through the children the canon's
 * component table names (and Tabs' panels), each template's component once
 * per item of its bound list, a relative binding read against that item.
 * Bounded by the canon's depth and list caps and by `maxVisits` components:
 * `complete` is false when the walk stopped at that bound with components
 * left to visit, whose pictures and sounds it never saw.
 */
function collectMediaSlots(
  spec: CardSpec,
  data: Record<string, unknown>,
  maxVisits: number = LIMITS.maxRenderedNodes,
): { slots: MediaSlot[]; complete: boolean } {
  const components = Array.isArray(spec.components) ? spec.components : [];
  const byId = new Map<string, { component: Record<string, unknown>; index: number }>();
  components.forEach((component, index) => {
    if (isPlainObject(component) && typeof component.id === "string" && !byId.has(component.id)) {
      byId.set(component.id, { component, index });
    }
  });
  const slots: MediaSlot[] = [];
  const seen = new Set<string>();
  const addData = (pointer: string, kind: MediaKind, option?: string) => {
    // Once per place and kind: a value bound to a picture and a sound is both.
    if (!seen.has(`${kind}:${pointer}`)) {
      seen.add(`${kind}:${pointer}`);
      slots.push(option ? { in: "data", pointer, kind, option } : { in: "data", pointer, kind });
    }
  };
  let visits = 0;
  let complete = true;

  const visit = (id: string, scope: string, depth: number, trail: ReadonlySet<string>): void => {
    const entry = byId.get(id);
    if (!entry || depth > LIMITS.maxDepth || trail.has(id)) {
      return;
    }
    if (visits >= maxVisits) {
      complete = false;
      return;
    }
    visits += 1;
    const { component, index } = entry;
    const name = typeof component.component === "string" ? component.component : "";
    const next = new Set(trail).add(id);

    if (name === "Image" || name === "AudioPlayer") {
      const kind: MediaKind = name === "Image" ? "image" : "audio";
      const bound = bindingPath(component.url);
      if (bound) {
        addData(absolute(bound, scope), kind);
      } else if (typeof component.url === "string") {
        slots.push({ in: "spec", at: `/components/${index}/url`, kind, value: component.url });
      }
    } else if (name === "Mark") {
      // A carrier's or a brand's logo (DECISIONS 67), drawn in place of its letters once it loads.
      const bound = bindingPath(component.image);
      if (bound) {
        addData(absolute(bound, scope), "image");
      } else if (typeof component.image === "string") {
        slots.push({ in: "spec", at: `/components/${index}/image`, kind: "image", value: component.image });
      }
    } else if (name === "ChoiceCards") {
      const bound = bindingPath(component.options);
      if (bound) {
        const listPointer = absolute(bound, scope);
        const list = readPointer(data, listPointer);
        if (Array.isArray(list)) {
          list.slice(0, LIMITS.maxListItems).forEach((item, i) => {
            if (isPlainObject(item) && item.image !== undefined) {
              addData(`${listPointer}/${i}/image`, "image", `${listPointer}/${i}`);
            }
          });
        }
      } else if (Array.isArray(component.options)) {
        component.options.forEach((item, i) => {
          if (!isPlainObject(item)) {
            return;
          }
          const imageBound = bindingPath(item.image);
          if (imageBound) {
            addData(absolute(imageBound, scope), "image");
          } else if (typeof item.image === "string") {
            slots.push({ in: "spec", at: `/components/${index}/options/${i}/image`, kind: "image", value: item.image });
          }
        });
      }
    }

    const props = (COMPONENTS as Readonly<Record<string, ComponentSpec | undefined>>)[name]?.props ?? {};
    for (const [prop, propSpec] of Object.entries(props)) {
      const value = component[prop];
      if (propSpec.kind === "child" && typeof value === "string") {
        visit(value, scope, depth + 1, next);
      } else if (propSpec.kind === "children") {
        if (Array.isArray(value)) {
          for (const child of value) {
            if (typeof child === "string") {
              visit(child, scope, depth + 1, next);
            }
          }
        } else if (isPlainObject(value) && typeof value.componentId === "string" && typeof value.path === "string") {
          const listPointer = absolute(value.path, scope);
          const list = readPointer(data, listPointer);
          if (Array.isArray(list)) {
            const items = Math.min(list.length, LIMITS.maxListItems);
            for (let i = 0; i < items; i += 1) {
              visit(value.componentId, `${listPointer}/${i}`, depth + 1, next);
            }
          }
        }
      }
    }
    // Tabs hold their panels in records, as countRenderedNodes reads them.
    if (Array.isArray(component.tabs)) {
      for (const tab of component.tabs) {
        if (isPlainObject(tab) && typeof tab.child === "string") {
          visit(tab.child, scope, depth + 1, next);
        }
      }
    }
  };

  visit("root", "", 1, new Set());
  return { slots, complete };
}

/**
 * How far a read walks a stored card for its media: a card stored before the gate held the node cap may draw past it,
 * and a read still resolves (or nulls) every picture it draws, up to the bound the canon's list walk takes for a bomb.
 */
const READ_VISITS = LIMITS.maxRenderedNodes * 25;

function isAbsent(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/**
 * The `ui_show` check: every picture and sound the card can draw passes
 * `checkMediaSource`, and there are at most `MEDIA_LIMITS.maxPerCard` of
 * them. Errors are located in the card (`/data/results/2/image`,
 * `/components/4/url`), at most eight.
 */
export function checkCardMedia(
  spec: CardSpec,
  data: Record<string, unknown>,
): { ok: true } | { ok: false; errors: LocatedError[] } {
  const errors: LocatedError[] = [];
  let count = 0;
  const { slots, complete } = collectMediaSlots(spec, data);
  if (!complete) {
    // The walk stopped at the node cap with parts of the card unread: a check that passed what it never saw would let a
    // raw address or a local host through on the cards past the cap (a 100-card flip deck's backs).
    return {
      ok: false,
      errors: [
        {
          path: "/components",
          message: `the card draws more than ${LIMITS.maxRenderedNodes} parts, so its pictures and sounds cannot all be checked`,
          hint: "Show fewer items, or split them across cards.",
        },
      ],
    };
  }
  for (const slot of slots) {
    const value = slot.in === "data" ? readPointer(data, slot.pointer) : slot.value;
    if (isAbsent(value)) {
      continue;
    }
    count += 1;
    const path = slot.in === "data" ? `/data${slot.pointer}` : slot.at;
    if (count === MEDIA_LIMITS.maxPerCard + 1) {
      errors.push({
        path,
        message: `a card shows at most ${MEDIA_LIMITS.maxPerCard} pictures and sounds`,
        hint: "Show fewer items, or leave the picture out of some.",
      });
    }
    const checked = checkMediaSource(value, { kind: slot.kind });
    if (!checked.ok) {
      errors.push(
        checked.hint ? { path, message: checked.message, hint: checked.hint } : { path, message: checked.message },
      );
    }
    if (errors.length >= 8) {
      break;
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true };
}

/**
 * The card as one reader sees it: each handle in the data replaced by the URL
 * `resolveMediaUrl` builds for this read, a value that cannot be drawn by
 * null (the placeholder), a choice card's missing alt filled from its title.
 * An https string that passes is left exactly as it is, and so is the spec,
 * whose literals were checked before storage and never change. Returns the
 * same record when nothing changes, otherwise a copy; never stored.
 */
export function resolveCardMedia(card: CardRecord, ctx: MediaContext): CardRecord {
  const copy: { data?: Record<string, unknown> } = {};
  const write = (pointer: string, value: unknown) => {
    copy.data ??= structuredClone(card.data);
    writePointer(copy.data, pointer, value);
  };
  for (const slot of collectMediaSlots(card.spec, card.data, READ_VISITS).slots) {
    if (slot.in !== "data") {
      continue;
    }
    const value = readPointer(card.data, slot.pointer);
    if (isAbsent(value)) {
      continue;
    }
    const url = resolveMediaUrl(value, ctx, slot.kind);
    if (url === null || typeof value !== "string") {
      write(slot.pointer, url);
    }
    if (url !== null && slot.option) {
      const option = readPointer(card.data, slot.option);
      if (isPlainObject(option) && option.alt === undefined && option.imageAlt === undefined) {
        const alt = altFrom(option.title);
        if (alt) {
          write(`${slot.option}/alt`, alt);
        }
      }
    }
  }
  return copy.data ? { ...card, data: copy.data } : card;
}

/** The kinds of handle (`src`, `workspace`, `avatar`) a card's drawn data holds. */
function handleKinds(card: CardRecord): Set<string> {
  const kinds = new Set<string>();
  for (const slot of collectMediaSlots(card.spec, card.data, READ_VISITS).slots) {
    const value = slot.in === "data" ? readPointer(card.data, slot.pointer) : undefined;
    if (isPlainObject(value)) {
      for (const key of Object.keys(value)) {
        kinds.add(key);
      }
    }
  }
  return kinds;
}

/** Who is reading, from the connection: its paired device, when it has one. */
export type CardMediaReader = { deviceId?: string | null };

/** The read path's collaborators; tests inject them, the read RPCs use the defaults. */
export type CardMediaDeps = {
  /** The instance's public address. */
  origin: () => string | null;
  /** The workspace a session's workspace tools default to. */
  workspaceFor: (sessionKey: string) => Promise<string | null>;
  /** A paired device's live operator token. */
  signerFor: (deviceId: string) => Promise<{ deviceId: string; token: string } | null>;
  now: () => number;
};

/** The collaborators the read RPCs use. */
export const defaultCardMediaDeps: CardMediaDeps = {
  origin: () => process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL?.trim() || process.env.PLAYER_ONE_PUBLIC_URL?.trim() || null,
  // Loaded on first use, so a card without a handle never reaches the
  // database or the pairing store, and this module stays light to import.
  workspaceFor: async (sessionKey) => {
    const { resolveSessionProjectWorkspace } = await import("../agents/session-project-workspace.js");
    return resolveSessionProjectWorkspace(sessionKey)?.workspaceId ?? null;
  },
  signerFor: async (deviceId) => {
    const { getPairedDevice } = await import("../infra/device-pairing.js");
    const device = await getPairedDevice(deviceId);
    const operator = device?.tokens?.operator;
    return device && operator?.token && !operator.revokedAtMs
      ? { deviceId: device.deviceId, token: operator.token } // secret-scan-ok: a reference to the stored token
      : null;
  },
  now: () => Date.now(),
};

/**
 * The read RPCs' entry: the cards as this reader sees them. The pairing store
 * and the session's workspace are only read when a card holds a workspace
 * handle, once per read. Never throws: when a collaborator fails, every
 * handle becomes the placeholder rather than the read failing.
 */
export async function resolveCardsForReader(
  cards: readonly CardRecord[],
  reader: CardMediaReader,
  deps: CardMediaDeps = defaultCardMediaDeps,
): Promise<CardRecord[]> {
  try {
    const kinds = cards.map(handleKinds);
    if (kinds.every((set) => set.size === 0)) {
      return cards.map((card) => resolveCardMedia(card, NO_CONTEXT));
    }
    const origin = deps.origin();
    const anyWorkspace = kinds.some((set) => set.has("workspace"));
    const signer = anyWorkspace && reader.deviceId ? await deps.signerFor(reader.deviceId) : null;
    const nowSeconds = Math.floor(deps.now() / 1000);
    const workspaces = new Map<string, string | null>();
    const resolved: CardRecord[] = [];
    for (const [index, card] of cards.entries()) {
      let workspaceId: string | null = null;
      if (signer && kinds[index]?.has("workspace")) {
        if (!workspaces.has(card.sessionKey)) {
          workspaces.set(card.sessionKey, await deps.workspaceFor(card.sessionKey));
        }
        workspaceId = workspaces.get(card.sessionKey) ?? null;
      }
      resolved.push(resolveCardMedia(card, { origin, workspaceId, signer, nowSeconds }));
    }
    return resolved;
  } catch {
    return cards.map((card) => resolveCardMedia(card, NO_CONTEXT));
  }
}
