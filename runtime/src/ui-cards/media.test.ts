/**
 * The card media checks and builders (seam S10): every refusal in
 * `checkMediaSource` against a hostile corpus (schemes, raw IPs, local names,
 * SVG disguises, traversal, hidden characters), each beside an accepted value
 * of the same shape so a refusal can never pass by refusing everything; the
 * walk over a card's spec and data that `checkCardMedia` and
 * `resolveCardMedia` share; and the read path with its collaborators
 * injected. The URLs against the real routes are in `media.routes.test.ts`.
 */
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { isAllowedMediaUrl } from "../canon/a2ui-chat-catalogue.mjs";
import { workspaceFileMime } from "../gateway/player-one-http/handler.js";
import { parseWorkspaceMediaReference, workspaceFileUrl } from "../workspaces/media-reference-grammar.js";
import {
  AVATAR_ROUTE,
  altFrom,
  type CardMediaDeps,
  checkCardMedia,
  checkMediaSource,
  MEDIA_LIMITS,
  type MediaContext,
  resolveCardMedia,
  resolveCardsForReader,
  resolveMediaUrl,
  SIGNED_URL_WINDOW_SECONDS,
  signWorkspaceFileQuery,
  WORKSPACE_FILE_ROUTE,
} from "./media.js";
import type { CardRecord, CardSpec } from "./types.js";

const ZWSP = String.fromCharCode(0x200b);
const RLO = String.fromCharCode(0x202e);
const NUL = String.fromCharCode(0);

const BRAVE_THUMB =
  "https://imgs.search.brave.com/HFelgdm6HlJHOj5ZSxWCgGgsKeFsas_xLvwfVYTKFqM/rs:fit:200:200:1:0/g:ce/aHR0cHM6Ly91cGxv/YWQud2lraW1lZGlh/Lm9yZy93aWtpcGVk/aWEvY29tbW9ucy90/aHVtYi8wLzBjL0Jy/YXZlX2xvZ29fMjAy/Mi5zdmcvMTIwMHB4/LUJyYXZlX2xvZ29f/MjAyMi5zdmcucG5n";

function refusal(value: unknown, kind: "image" | "audio" = "image"): string {
  const checked = checkMediaSource(value, { kind });
  expect(checked.ok, `expected a refusal for ${JSON.stringify(value)}`).toBe(false);
  return checked.ok ? "" : checked.message;
}

function accepted(value: unknown, kind: "image" | "audio" = "image") {
  const checked = checkMediaSource(value, { kind });
  expect(checked.ok, `expected ${JSON.stringify(value)} to pass: ${checked.ok ? "" : checked.message}`).toBe(true);
  return checked.ok ? checked.source : undefined;
}

describe("checkMediaSource: web addresses", () => {
  it("accepts https pictures, as a string or as { src }", () => {
    expect(accepted(BRAVE_THUMB)).toEqual({ src: BRAVE_THUMB });
    expect(accepted({ src: BRAVE_THUMB })).toEqual({ src: BRAVE_THUMB });
    expect(accepted("https://cdn.example.org/a.jpg?w=200&h=100")).toEqual({
      src: "https://cdn.example.org/a.jpg?w=200&h=100",
    });
    // A PNG rendering of an SVG (Wikimedia's thumbnails) is a PNG.
    accepted(
      "https://upload.wikimedia.org/wikipedia/commons/thumb/0/0c/Brave_logo_2022.svg/1200px-Brave_logo_2022.svg.png",
    );
    // An SVG named only in the fragment is not what the server sends.
    accepted("https://cdn.example.org/a.png#.svg");
    // A sound has no file name to go by.
    accepted("https://cdn.example.org/stream?id=42", "audio");
  });

  it("normalises the address the way the browser will read it", () => {
    expect(accepted("  HTTPS://CDN.Example.ORG/A.png  ")).toEqual({ src: "https://cdn.example.org/A.png" });
    expect(accepted("https://bücher.example/x.jpg")).toEqual({ src: "https://xn--bcher-kva.example/x.jpg" });
  });

  it.each([
    ["plain http", "http://cdn.example.org/a.png"],
    ["HTTP in capitals", "HTTP://cdn.example.org/a.png"],
    ["a data URL", "data:image/png;base64,iVBORw0KGgo="],
    ["an SVG data URL", "data:image/svg+xml,<svg onload=alert(1)>"],
    ["a blob URL", "blob:https://cdn.example.org/0e0c-11"],
    ["javascript", "javascript:alert(1)"],
    ["javascript in mixed case", "JaVaScRiPt:alert(1)"],
    ["javascript behind a tab", "java\tscript:alert(1)"],
    ["a file URL", "file:///etc/passwd"],
    ["ftp", "ftp://cdn.example.org/a.png"],
    ["protocol-relative", "//cdn.example.org/a.png"],
    ["https without slashes", "https:cdn.example.org/a.png"],
    ["https with one slash", "https:/cdn.example.org/a.png"],
    ["a workspace link", "workspace://ws-1/media/a.png"],
    ["a bare path", "media/a.png"],
  ])("refuses %s", (_label, value) => {
    expect(refusal(value)).toMatch(/https:\/\/|space|hidden/);
  });

  it("names the way out for the common slips", () => {
    expect(checkMediaSource("http://cdn.example.org/a.png")).toMatchObject({
      hint: "Use the https:// address of the same file.",
    });
    expect(checkMediaSource("data:image/png;base64,AA==")).toMatchObject({
      hint: expect.stringContaining('"workspace"'),
    });
    expect(checkMediaSource("media/a.png")).toMatchObject({
      hint: 'A file in the workspace is { "workspace": "media/a.png" }.',
    });
  });

  it.each([
    ["loopback", "https://127.0.0.1/a.png"],
    ["a private address", "https://10.0.0.1/a.png"],
    ["the metadata service", "https://169.254.169.254/latest/meta-data/"],
    ["IPv6 loopback", "https://[::1]/a.png"],
    ["IPv4 inside IPv6", "https://[::ffff:127.0.0.1]/a.png"],
    ["hex", "https://0x7f.1/a.png"],
    ["one number", "https://2130706433/a.png"],
    ["short form", "https://127.1/a.png"],
    ["octal", "https://017700000001/a.png"],
  ])("refuses a raw IP: %s", (_label, value) => {
    expect(refusal(value)).toBe("the address is a raw IP");
  });

  it.each([
    "https://localhost/a.png",
    "https://LOCALHOST./a.png",
    "https://app.localhost/a.png",
    "https://router/a.png",
    "https://printer.local/a.png",
    "https://metadata.google.internal/a.png",
    "https://nas.lan/a.png",
    "https://box.home.arpa/a.png",
    "https://db.localdomain/a.png",
    "https://wiki.corp/a.png",
    "https://nas.home/a.png",
    "https://portal.intranet/a.png",
    "https://git.private/a.png",
  ])("refuses a name on a local network: %s", (value) => {
    expect(refusal(value)).toBe("the address names a machine on a local network, not a public site");
  });

  it("refuses credentials in the address", () => {
    expect(refusal("https://user:secret@cdn.example.org/a.png")).toBe("the address carries a user name or password");
    expect(refusal("https://user@cdn.example.org/a.png")).toBe("the address carries a user name or password");
  });

  it.each([
    ["by name", "https://cdn.example.org/logo.svg"],
    ["in capitals", "https://cdn.example.org/LOGO.SVG"],
    ["compressed", "https://cdn.example.org/logo.svgz"],
    ["behind a query", "https://cdn.example.org/logo.svg?v=2"],
    ["behind a fragment", "https://cdn.example.org/logo.svg#x.png"],
    ["with a trailing slash", "https://cdn.example.org/logo.svg/"],
    ["%-encoded dot", "https://cdn.example.org/logo%2Esvg"],
    ["%-encoded name", "https://cdn.example.org/%6c%6f%67%6f%2e%73%76%67"],
    ["with path parameters", "https://cdn.example.org/logo.svg;jsessionid=1"],
    ["as a format", "https://cdn.example.org/render?format=svg"],
    ["as a format in capitals", "https://cdn.example.org/render?fm=SVG"],
    ["as a type", "https://cdn.example.org/render?type=image/svg%2Bxml"],
    ["as a type with a plus", "https://cdn.example.org/render?type=image/svg+xml"],
    ["through a proxy", "https://cdn.example.org/_next/image?url=https%3A%2F%2Fx.example%2Fa.svg&w=64"],
    ["as a bare query name", "https://cdn.example.org/render?svg"],
  ])("refuses an SVG %s", (_label, value) => {
    expect(refusal(value)).toBe("a picture is never an SVG");
  });

  it("does not take a word that merely contains svg for SVG", () => {
    accepted("https://cdn.example.org/render?name=mysvgpicture&q=svg+icons");
    accepted("https://cdn.example.org/svg-icons/star.png");
  });

  it.each([
    ["a space", "https://cdn.example.org/a b.png"],
    ["a newline", "https://cdn.example.org/a\n.png"],
    ["a zero-width space in the host", `https://exa${ZWSP}mple.org/a.png`],
    ["a direction override", `https://cdn.example.org/${RLO}gnp.exe`],
    ["an encoded NUL", "https://cdn.example.org/a%00.png"],
    ["an encoded zero-width space", "https://cdn.example.org/a%E2%80%8B.png"],
  ])("refuses %s in the address", (_label, value) => {
    expect(refusal(value)).toMatch(/space or a hidden character|hidden character/);
  });

  it("refuses broken %-encoding", () => {
    expect(refusal("https://cdn.example.org/a%E0%A4%A.png")).toBe("the address has broken %-encoding");
  });

  it("caps the length at the canon's Image.url cap", () => {
    const base = "https://cdn.example.org/";
    const fits = `${base}${"a".repeat(MEDIA_LIMITS.maxUrlChars - base.length - 4)}.png`;
    expect(fits.length).toBe(MEDIA_LIMITS.maxUrlChars);
    accepted(fits);
    expect(refusal(`${fits}x`)).toBe(
      `the address is ${MEDIA_LIMITS.maxUrlChars + 1} characters; the limit is ${MEDIA_LIMITS.maxUrlChars}`,
    );
    expect(MEDIA_LIMITS.maxUrlChars).toBe(2048);
  });

  it("agrees with the UI's guard on everything it accepts", () => {
    for (const value of [BRAVE_THUMB, "https://cdn.example.org/a.jpg?w=1", "  HTTPS://CDN.Example.ORG/A.png  "]) {
      const source = accepted(value) as { src: string };
      expect(isAllowedMediaUrl(source.src)).toBe(true);
    }
  });
});

describe("checkMediaSource: workspace files", () => {
  it("accepts a relative path to a picture or a sound", () => {
    expect(accepted({ workspace: "media/cat.png" })).toEqual({ workspace: "media/cat.png" });
    expect(accepted({ workspace: "Photos/My Cat 2.JPG" })).toEqual({ workspace: "Photos/My Cat 2.JPG" });
    expect(accepted({ workspace: "Fotos/Größe.webp" })).toEqual({ workspace: "Fotos/Größe.webp" });
    expect(accepted({ workspace: "voice/note.m4a" }, "audio")).toEqual({ workspace: "voice/note.m4a" });
    // A leading ./ and surrounding space are slips, not refusals.
    expect(accepted({ workspace: " ./media/cat.png " })).toEqual({ workspace: "media/cat.png" });
  });

  it.each([
    ["a parent step", "../secret.png", "the path may not step out of its folder"],
    ["a parent step inside", "media/../../x.png", "the path may not step out of its folder"],
    ["a dot segment", "media/./a.png", "the path may not step out of its folder"],
    ["an absolute path", "/etc/passwd.png", "the path must be relative to the workspace"],
    ["a home path", "~/x.png", "the path must be relative to the workspace"],
    ["a drive letter", "C:/x.png", "a workspace file is a path inside the workspace, not an address"],
    ["a backslash", "media\\..\\x.png", "the path carries a backslash or a hidden character"],
    ["a doubled slash", "media//a.png", "the path has an empty segment"],
    ["a trailing slash", "media/", "the path has an empty segment"],
    ["the env file", ".env", "the path names a hidden file or folder"],
    ["git config", ".git/config", "the path names a hidden file or folder"],
    ["a hidden picture", "media/.secret.png", "the path names a hidden file or folder"],
    ["an encoded parent", "%2e%2e/a.png", "the path is %-encoded"],
    ["an encoded slash", "media%2fa.png", "the path is %-encoded"],
    ["a NUL", `a.png${NUL}.txt`, "the path carries a backslash or a hidden character"],
    ["a direction override", `media/${RLO}gnp.png`, "the path carries a backslash or a hidden character"],
    [
      "a workspace link",
      "workspace://ws-1/media/a.png",
      "a workspace file is a path inside the workspace, not an address",
    ],
    ["an address", "https://cdn.example.org/a.png", "a workspace file is a path inside the workspace, not an address"],
    ["nothing", "  ", "a workspace file needs a path"],
  ])("refuses %s", (_label, path, message) => {
    expect(refusal({ workspace: path })).toBe(message);
  });

  it("names the way out for a workspace link", () => {
    expect(checkMediaSource({ workspace: "workspace://ws-1/media/a.png" })).toMatchObject({
      hint: 'Pass the path after the workspace: { "workspace": "media/photo.png" }.',
    });
  });

  it("refuses SVG and every file that is not a picture or a sound of the asked kind", () => {
    expect(refusal({ workspace: "media/a.svg" })).toBe("a picture is never an SVG");
    expect(refusal({ workspace: "media/A.SVGZ" })).toBe("a picture is never an SVG");
    expect(refusal({ workspace: "notes/page.html" })).toMatch(/^a picture from the workspace is a \.png/);
    expect(refusal({ workspace: "auth-profiles.json" })).toMatch(/^a picture from the workspace is a/);
    expect(refusal({ workspace: "media/song.mp3" })).toMatch(/^a picture from the workspace/);
    expect(refusal({ workspace: "media/cat.png" }, "audio")).toMatch(/^a sound from the workspace/);
    expect(refusal({ workspace: "Makefile" })).toMatch(/^a picture from the workspace/);
  });

  it("caps the path", () => {
    accepted({ workspace: `${"a".repeat(MEDIA_LIMITS.maxPathChars - 4)}.png` });
    expect(refusal({ workspace: `${"a".repeat(MEDIA_LIMITS.maxPathChars - 3)}.png` })).toMatch(
      /^the path is 513 characters/,
    );
  });

  it("accepts only what the workspace route serves as that kind", () => {
    const images = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico"];
    const sounds = [".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".flac", ".weba"];
    for (const ext of images) {
      accepted({ workspace: `media/a${ext}` });
      expect(workspaceFileMime(`/w/a${ext}`)).toMatch(/^image\//);
    }
    for (const ext of sounds) {
      accepted({ workspace: `media/a${ext}` }, "audio");
      expect(workspaceFileMime(`/w/a${ext}`)).toMatch(/^audio\//);
    }
    // The route types these as pictures too, and a card refuses them.
    expect(workspaceFileMime("/w/a.svg")).toBe("image/svg+xml");
    refusal({ workspace: "media/a.svg" });
  });

  it("only accepts a path the workspace:// grammar reads back unchanged", () => {
    for (const path of [
      "media/cat.png",
      "Photos/My Cat 2.JPG",
      "Fotos/Größe.webp",
      "a (1).png",
      "x#y?.png",
      "100% done.png",
    ]) {
      const checked = checkMediaSource({ workspace: path });
      if (!checked.ok) {
        continue;
      }
      const relative = (checked.source as { workspace: string }).workspace;
      expect(parseWorkspaceMediaReference(workspaceFileUrl("ws-1", relative)).relativePath).toBe(relative);
    }
  });
});

describe("checkMediaSource: avatars", () => {
  it("accepts an agent id, trimmed and folded as the runtime folds it", () => {
    expect(accepted({ avatar: "main" })).toEqual({ avatar: "main" });
    expect(accepted({ avatar: " Research_Bot-2 " })).toEqual({ avatar: "research_bot-2" });
  });

  it.each(["../main", "main/avatar", "%2e%2e", "a b", "-lead", "main.png", "", "x".repeat(65), `ma${ZWSP}in`])(
    "refuses %j",
    (id) => {
      expect(refusal({ avatar: id })).toBe("that is not an agent id");
    },
  );

  it("is a picture, never a sound", () => {
    expect(refusal({ avatar: "main" }, "audio")).toBe("an agent's face is a picture, not a sound");
  });
});

describe("checkMediaSource: the handle itself", () => {
  it.each([
    [null],
    [42],
    [["https://cdn.example.org/a.png"]],
    [{}],
    [{ src: "https://cdn.example.org/a.png", workspace: "a.png" }],
    [{ src: 42 }],
    [{ workspace: { path: "a.png" } }],
  ])("refuses %j", (value) => {
    expect(checkMediaSource(value).ok).toBe(false);
  });

  it("names src for the common misnaming", () => {
    expect(checkMediaSource({ url: "https://cdn.example.org/a.png" })).toEqual({
      ok: false,
      message: 'a media handle has no "url"',
      hint: 'Name it "src".',
    });
    expect(checkMediaSource(JSON.parse('{"__proto__":"https://cdn.example.org/a.png"}')).ok).toBe(false);
  });
});

describe("altFrom", () => {
  it("makes one capped line of a title", () => {
    expect(altFrom("  The   central\npier ")).toBe("The central pier");
    expect(altFrom("")).toBeUndefined();
    expect(altFrom(42)).toBeUndefined();
    const long = altFrom("word ".repeat(40)) ?? "";
    expect(long.length).toBe(MEDIA_LIMITS.maxAltChars);
    expect(long.endsWith("\u2026")).toBe(true);
  });
});

// ── URLs ──────────────────────────────────────────────────────────────────

const NOW = 1_791_000_000; // 2026-10-03, mid-window
const SIGNER = { deviceId: "device-reader", token: "device-reader-token-0123456789" }; // secret-scan-ok: test fixture
const CTX: MediaContext = { origin: "https://ai.example.org", workspaceId: "ws-1", signer: SIGNER, nowSeconds: NOW };

describe("resolveMediaUrl", () => {
  it("hands a web address back as it is", () => {
    expect(resolveMediaUrl(BRAVE_THUMB, CTX)).toBe(BRAVE_THUMB);
    expect(resolveMediaUrl({ src: BRAVE_THUMB }, CTX)).toBe(BRAVE_THUMB);
  });

  it("builds the avatar route on the instance's origin", () => {
    expect(resolveMediaUrl({ avatar: "Main" }, CTX)).toBe(`https://ai.example.org${AVATAR_ROUTE}/main`);
    expect(resolveMediaUrl({ avatar: "main" }, { ...CTX, origin: "https://ai.example.org/some/path/" })).toBe(
      "https://ai.example.org/__avatars__/main",
    );
  });

  it("signs the workspace route for the reader's device, as the browser does", () => {
    const url = new URL(resolveMediaUrl({ workspace: "Photos/My Cat.png" }, CTX) ?? "");
    expect(`${url.origin}${url.pathname}`).toBe(`https://ai.example.org${WORKSPACE_FILE_ROUTE}`);
    expect(url.searchParams.get("workspaceId")).toBe("ws-1");
    expect(url.searchParams.get("path")).toBe("Photos/My Cat.png");
    expect(url.searchParams.get("deviceId")).toBe(SIGNER.deviceId);
    const expires = Number(url.searchParams.get("expires"));
    // Stable within a week, valid for at least one more, never past two.
    expect(expires % SIGNED_URL_WINDOW_SECONDS).toBe(0);
    expect(expires).toBeGreaterThan(NOW + SIGNED_URL_WINDOW_SECONDS);
    expect(expires).toBeLessThanOrEqual(NOW + SIGNED_URL_WINDOW_SECONDS * 2);
    const expected = createHmac("sha256", SIGNER.token).update(`${expires}:ws-1:Photos/My Cat.png`).digest("hex");
    expect(url.searchParams.get("sig")).toBe(expected);
    expect(resolveMediaUrl({ workspace: "Photos/My Cat.png" }, { ...CTX, nowSeconds: NOW + 60 })).toBe(url.toString());
    expect(isAllowedMediaUrl(url.toString())).toBe(true);
  });

  it("builds nothing it cannot stand behind", () => {
    expect(resolveMediaUrl({ workspace: "../x.png" }, CTX)).toBeNull();
    expect(resolveMediaUrl("http://cdn.example.org/a.png", CTX)).toBeNull();
    expect(resolveMediaUrl({ avatar: "main" }, { ...CTX, origin: null })).toBeNull();
    expect(resolveMediaUrl({ avatar: "main" }, { ...CTX, origin: "http://localhost:18789" })).toBeNull();
    expect(resolveMediaUrl({ avatar: "main" }, { ...CTX, origin: "https://user:pw@ai.example.org" })).toBeNull();
    expect(resolveMediaUrl({ workspace: "a.png" }, { ...CTX, workspaceId: null })).toBeNull();
    expect(resolveMediaUrl({ workspace: "a.png" }, { ...CTX, signer: null })).toBeNull();
    expect(resolveMediaUrl({ workspace: "song.mp3" }, CTX, "audio")).not.toBeNull();
    expect(resolveMediaUrl({ workspace: "song.mp3" }, CTX, "image")).toBeNull();
  });

  it("signs exactly the message the route verifies", () => {
    const query = new URLSearchParams(
      signWorkspaceFileQuery({ workspaceId: "ws-1", path: "a+b & c.png", signer: SIGNER, nowSeconds: NOW }),
    );
    // The route reads these back with searchParams.get, so a + or & in a
    // name must survive the round trip.
    expect(query.get("path")).toBe("a+b & c.png");
    const message = `${query.get("expires")}:${query.get("workspaceId")}:${query.get("path")}`;
    expect(query.get("sig")).toBe(createHmac("sha256", SIGNER.token).update(message).digest("hex"));
  });
});

// ── Cards ─────────────────────────────────────────────────────────────────

function record(spec: CardSpec, data: Record<string, unknown>): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "player-one-chat@1",
    uiId: "ui_abcdefghijklmnopqrst",
    sessionKey: "agent:main:main",
    projectId: null,
    title: "T",
    spec,
    data,
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "main",
    notes: null,
    createdAt: "t0",
    updatedAt: "t0",
    answeredEntryId: null,
  };
}

/** The value at a JSON pointer in a card's data, as the reader receives it. */
function at(card: CardRecord | undefined, pointer: string): unknown {
  let current: unknown = card?.data;
  for (const segment of pointer.split("/").slice(1)) {
    current = current && typeof current === "object" ? (current as Record<string, unknown>)[segment] : undefined;
  }
  return current;
}

/** The query of the URL at a pointer. */
function query(card: CardRecord | undefined, pointer: string, name: string): string | null {
  return new URL(String(at(card, pointer))).searchParams.get(name);
}

/** A results-like card: a hero picture, a list template whose rows bind a relative picture, a sound, choice cards bound to the data. */
const SPEC: CardSpec = {
  components: [
    { id: "root", component: "Column", children: ["hero", "rows", "clip", "pick", "tabs"] },
    { id: "hero", component: "Image", url: { path: "/hero" }, description: "Hero" },
    { id: "rows", component: "List", children: { componentId: "row", path: "/results" } },
    { id: "row", component: "Row", children: ["row-image", "row-title"] },
    { id: "row-image", component: "Image", url: { path: "image" } },
    { id: "row-title", component: "Text", text: { path: "title" } },
    { id: "clip", component: "AudioPlayer", url: { path: "/clip" } },
    { id: "pick", component: "ChoiceCards", options: { path: "/options" }, value: { path: "/picked" } },
    { id: "tabs", component: "Tabs", tabs: [{ title: "More", child: "more" }], children: [] },
    { id: "more", component: "Image", url: "https://cdn.example.org/static.png" },
    { id: "orphan", component: "Image", url: { path: "/never-drawn" } },
  ],
  root: "root",
};

function data(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hero: { workspace: "media/hero.jpg" },
    results: [
      { title: "One", image: { src: BRAVE_THUMB } },
      { title: "Two", image: "https://cdn.example.org/two.png" },
      { title: "Three", image: { avatar: "main" } },
      { title: "Four" },
    ],
    clip: { workspace: "voice/note.m4a" },
    options: [
      { value: "a", title: "Ferry at dusk", image: { workspace: "media/a.png" } },
      { value: "b", title: "B", image: "https://cdn.example.org/b.png", alt: "Given" },
      { value: "c", title: "C" },
    ],
    "never-drawn": { workspace: "../escape.png" },
    ...overrides,
  };
}

describe("checkCardMedia", () => {
  it("passes a card whose every picture and sound passes", () => {
    expect(checkCardMedia(SPEC, data())).toEqual({ ok: true });
  });

  it("locates a bad value bound at the top, inside a template row, in a sound and in a choice card", () => {
    const result = checkCardMedia(
      SPEC,
      data({
        hero: { workspace: "../../etc/shadow.png" },
        results: [{ title: "One", image: "https://127.0.0.1/a.png" }],
        clip: { avatar: "main" },
        options: [{ value: "a", title: "A", image: { workspace: "a.svg" } }],
      }),
    );
    expect(result).toEqual({
      ok: false,
      errors: [
        { path: "/data/hero", message: "the path may not step out of its folder" },
        { path: "/data/results/0/image", message: "the address is a raw IP", hint: "Use the site's own name." },
        { path: "/data/clip", message: "an agent's face is a picture, not a sound" },
        { path: "/data/options/0/image", message: "a picture is never an SVG", hint: "Use a PNG, JPEG, WebP or GIF." },
      ],
    });
  });

  it("checks a literal in the spec more strictly than the canon does", () => {
    const spec: CardSpec = {
      components: [
        { id: "root", component: "Column", children: ["a", "b"] },
        { id: "a", component: "Image", url: "https://localhost/a.png" },
        { id: "b", component: "ChoiceCards", options: [{ value: "x", title: "X", image: "https://10.0.0.1/x.png" }] },
      ],
    };
    expect(checkCardMedia(spec, {})).toMatchObject({
      ok: false,
      errors: [{ path: "/components/1/url" }, { path: "/components/2/options/0/image" }],
    });
  });

  it("checks a Mark's logo (DECISIONS 67): a literal strictly, a bound one per row in the data", () => {
    const spec: CardSpec = {
      components: [
        { id: "root", component: "Column", children: ["brand", "rows"] },
        { id: "brand", component: "Mark", code: "B", image: "https://localhost/b.png" },
        { id: "rows", component: "List", children: { componentId: "row", path: "/flights" } },
        { id: "row", component: "Mark", code: { path: "carrier" }, image: { path: "logo" } },
      ],
    };
    const flights = [
      { carrier: "LH", logo: { src: BRAVE_THUMB } },
      { carrier: "KL", logo: { workspace: "logos/kl.svg" } },
      { carrier: "BA" },
    ];
    expect(checkCardMedia(spec, { flights })).toEqual({
      ok: false,
      errors: [
        { path: "/components/1/image", message: expect.any(String) },
        { path: "/data/flights/1/logo", message: "a picture is never an SVG", hint: "Use a PNG, JPEG, WebP or GIF." },
      ],
    });
    const fine = {
      ...spec,
      components: spec.components.map((c) => (c.id === "brand" ? { ...c, image: "https://cdn.example.org/b.png" } : c)),
    };
    expect(checkCardMedia(fine, { flights: [flights[0], flights[2]] })).toEqual({ ok: true });
  });

  it("walks a choice row's detail (DECISIONS 67): a picture in it is checked per item, as a row template's is", () => {
    const spec: CardSpec = {
      components: [
        {
          id: "root",
          component: "ChoiceCards",
          options: [
            { value: "a", title: "A" },
            { value: "b", title: "B" },
          ],
          columns: 1,
          detail: { componentId: "more", path: "/rows" },
        },
        { id: "more", component: "Image", url: { path: "plate" }, variant: "smallFeature" },
      ],
    };
    expect(
      checkCardMedia(spec, { rows: [{ plate: { src: BRAVE_THUMB } }, { plate: "https://cdn.example.org/b.png" }] }),
    ).toEqual({ ok: true });
    expect(
      checkCardMedia(spec, {
        rows: [{ plate: { src: BRAVE_THUMB } }, { plate: { workspace: "../../etc/passwd.png" } }],
      }),
    ).toMatchObject({
      ok: false,
      errors: [{ path: "/data/rows/1/plate" }],
    });
  });

  it("follows a literal choice card's bound image into the data", () => {
    const spec: CardSpec = {
      components: [
        { id: "root", component: "ChoiceCards", options: [{ value: "x", title: "X", image: { path: "/pics/x" } }] },
      ],
    };
    expect(checkCardMedia(spec, { pics: { x: { workspace: "a.png" } } })).toEqual({ ok: true });
    expect(checkCardMedia(spec, { pics: { x: { workspace: "/a.png" } } })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/pics/x" }],
    });
  });

  it("ignores what is never drawn and what is absent", () => {
    // `orphan` is not reachable from root, so its escape is not a picture this card shows.
    expect(checkCardMedia(SPEC, data({ hero: null, clip: "" }))).toEqual({ ok: true });
  });

  it("caps the pictures and sounds on one card", () => {
    const spec: CardSpec = {
      components: [
        { id: "root", component: "List", children: { componentId: "pic", path: "/pics" } },
        { id: "pic", component: "Image", url: { path: "src" } },
      ],
    };
    const pics = (n: number) => ({
      pics: Array.from({ length: n }, (_, i) => ({ src: `https://cdn.example.org/${i}.png` })),
    });
    expect(checkCardMedia(spec, pics(MEDIA_LIMITS.maxPerCard))).toEqual({ ok: true });
    // One list is held to the canon's list cap, which is the card cap, so the
    // card cap is passed through a second list.
    const two: CardSpec = {
      components: [
        { id: "root", component: "Column", children: ["l1", "l2"] },
        { id: "l1", component: "List", children: { componentId: "pic", path: "/pics" } },
        { id: "l2", component: "List", children: { componentId: "pic2", path: "/more" } },
        { id: "pic", component: "Image", url: { path: "src" } },
        { id: "pic2", component: "Image", url: { path: "src" } },
      ],
    };
    const result = checkCardMedia(two, {
      ...pics(MEDIA_LIMITS.maxPerCard),
      more: [{ src: "https://cdn.example.org/x.png" }],
    });
    expect(result).toEqual({
      ok: false,
      errors: [
        {
          path: "/data/more/0/src",
          message: `a card shows at most ${MEDIA_LIMITS.maxPerCard} pictures and sounds`,
          hint: "Show fewer items, or leave the picture out of some.",
        },
      ],
    });
  });

  it("checks a value bound to a picture and a sound as both", () => {
    const spec: CardSpec = {
      components: [
        { id: "root", component: "Column", children: ["pic", "clip"] },
        { id: "pic", component: "Image", url: { path: "/media" } },
        { id: "clip", component: "AudioPlayer", url: { path: "/media" } },
      ],
    };
    expect(checkCardMedia(spec, { media: { workspace: "voice/note.png" } })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/media", message: expect.stringMatching(/^a sound from the workspace/) }],
    });
    // Control: a web address is both a picture and a sound.
    expect(checkCardMedia(spec, { media: "https://cdn.example.org/clip" })).toEqual({ ok: true });
  });

  it("refuses a card it cannot walk to the end: a picture past the node cap is never passed unread", () => {
    // A flip deck with a picture on each back (DECISIONS 88): the walk reads every face before any back, so on a
    // 100-card deck it reached the cap among the faces and passed the backs unread.
    const deck = (n: number, at: number): [CardSpec, Record<string, unknown>] => [
      {
        components: [
          {
            id: "root",
            component: "CardStack",
            children: { componentId: "front", path: "/cards" },
            back: { componentId: "back", path: "/cards" },
          },
          { id: "front", component: "Column", children: ["word", "hint"] },
          { id: "word", component: "Text", text: { path: "front" } },
          { id: "hint", component: "Text", text: { path: "hint" } },
          { id: "back", component: "Column", children: ["picture"] },
          { id: "picture", component: "Image", url: { path: "backImage" } },
        ],
      },
      { cards: Array.from({ length: n }, (_, i) => (i === at ? { backImage: "https://192.168.1.1/x.jpg" } : {})) },
    ];
    // 1 + 5 a card: 79 cards are 396 nodes, walked whole; the raw address is found on the last back.
    expect(checkCardMedia(...deck(79, 78))).toMatchObject({
      ok: false,
      errors: [{ path: "/data/cards/78/backImage", message: "the address is a raw IP" }],
    });
    expect(checkCardMedia(...deck(100, 99))).toEqual({
      ok: false,
      errors: [
        {
          path: "/components",
          message: "the card draws more than 400 parts, so its pictures and sounds cannot all be checked",
          hint: "Show fewer items, or split them across cards.",
        },
      ],
    });
    // A card stored before the gate held the cap is still read whole: its bad picture is the placeholder.
    expect(at(resolveCardMedia(record(...deck(100, 99)), CTX), "/cards/99/backImage")).toBeNull();
  });

  it("survives a card that refers to itself", () => {
    const spec: CardSpec = {
      components: [
        { id: "root", component: "Card", child: "loop" },
        { id: "loop", component: "Card", child: "root" },
      ],
    };
    expect(checkCardMedia(spec, {})).toEqual({ ok: true });
  });
});

describe("resolveCardMedia", () => {
  it("replaces each handle with its URL and leaves web addresses, the spec and the stored record alone", () => {
    const card = record(SPEC, data());
    const before = structuredClone(card);
    const out = resolveCardMedia(card, CTX);

    expect(card).toEqual(before);
    expect(out).not.toBe(card);
    expect(out.spec).toBe(card.spec);
    expect(query(out, "/hero", "path")).toBe("media/hero.jpg");
    expect(at(out, "/results/0/image")).toBe(BRAVE_THUMB);
    expect(at(out, "/results/1/image")).toBe("https://cdn.example.org/two.png");
    expect(at(out, "/results/2/image")).toBe("https://ai.example.org/__avatars__/main");
    expect(at(out, "/results/3")).toEqual({ title: "Four" });
    expect(query(out, "/clip", "path")).toBe("voice/note.m4a");
    expect(query(out, "/options/0/image", "path")).toBe("media/a.png");
    // Every URL the reader gets passes the UI's one guard.
    for (const pointer of ["/hero", "/clip", "/results/0/image", "/results/2/image", "/options/0/image"]) {
      expect(isAllowedMediaUrl(at(out, pointer))).toBe(true);
    }
    // Not drawn, so not touched.
    expect(at(out, "/never-drawn")).toEqual({ workspace: "../escape.png" });
  });

  it("resolves a Mark's logo handle, a person's face among them, and leaves its letters alone (DECISIONS 67)", () => {
    const spec: CardSpec = {
      components: [
        { id: "root", component: "List", children: { componentId: "person", path: "/people" } },
        { id: "person", component: "Mark", code: { path: "initials" }, image: { path: "face" } },
      ],
    };
    const out = resolveCardMedia(
      record(spec, {
        people: [
          { initials: "MA", face: { avatar: "main" } },
          { initials: "JS", face: { workspace: "media/js.png" } },
        ],
      }),
      CTX,
    );
    expect(at(out, "/people/0/face")).toBe("https://ai.example.org/__avatars__/main");
    expect(query(out, "/people/1/face", "path")).toBe("media/js.png");
    expect(at(out, "/people/0/initials")).toBe("MA");
  });

  it("fills a choice card's missing alt from its title, and keeps a given one", () => {
    const out = resolveCardMedia(record(SPEC, data()), CTX);
    expect(at(out, "/options/0/alt")).toBe("Ferry at dusk");
    expect(at(out, "/options/1/alt")).toBe("Given");
    expect(at(out, "/options/2")).toEqual({ value: "c", title: "C" });
  });

  it("draws the placeholder for what cannot be resolved for this reader", () => {
    const out = resolveCardMedia(record(SPEC, data()), { ...CTX, signer: null });
    expect(at(out, "/hero")).toBeNull();
    expect(at(out, "/clip")).toBeNull();
    expect(at(out, "/results/2/image")).toBe("https://ai.example.org/__avatars__/main");
    expect(at(out, "/options/0/image")).toBeNull();
    expect(at(out, "/options/0/alt")).toBeUndefined();
  });

  it("nulls a stored value that would be refused today (a ui_update is not re-checked)", () => {
    const out = resolveCardMedia(
      record(SPEC, data({ results: [{ title: "x", image: "https://169.254.169.254/a.png" }] })),
      CTX,
    );
    expect(at(out, "/results/0/image")).toBeNull();
  });

  it("returns the very record when there is nothing to do", () => {
    const card = record(SPEC, {
      results: [{ title: "x", image: "https://cdn.example.org/x.png" }],
      options: [{ value: "b", title: "B", image: "https://cdn.example.org/b.png", alt: "B" }],
    });
    expect(resolveCardMedia(card, CTX)).toBe(card);
  });

  it("never writes through a prototype key", () => {
    const spec: CardSpec = { components: [{ id: "root", component: "Image", url: { path: "/__proto__/polluted" } }] };
    resolveCardMedia(record(spec, JSON.parse('{"__proto__":{"polluted":{"workspace":"a.png"}}}')), CTX);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("resolveCardsForReader", () => {
  function deps(overrides: Partial<CardMediaDeps> = {}) {
    return {
      origin: vi.fn(() => "https://ai.example.org"),
      workspaceFor: vi.fn(async () => "ws-1"),
      signerFor: vi.fn(async (deviceId: string) => (deviceId === SIGNER.deviceId ? SIGNER : null)),
      now: () => NOW * 1000,
      ...overrides,
    };
  }

  it("builds the reader's context once and resolves every card", async () => {
    const d = deps();
    const cards = [record(SPEC, data()), record(SPEC, data())];
    const out = await resolveCardsForReader(cards, { deviceId: SIGNER.deviceId }, d);
    expect(d.signerFor).toHaveBeenCalledTimes(1);
    expect(d.workspaceFor).toHaveBeenCalledTimes(1);
    expect(d.workspaceFor).toHaveBeenCalledWith("agent:main:main");
    expect(query(out[1], "/hero", "deviceId")).toBe(SIGNER.deviceId);
  });

  it("reads neither the pairing store nor the database for a card with only faces and web pictures", async () => {
    const d = deps();
    const card = record(SPEC, {
      results: [
        { title: "x", image: { avatar: "main" } },
        { title: "y", image: { src: BRAVE_THUMB } },
      ],
    });
    const [out] = await resolveCardsForReader([card], { deviceId: SIGNER.deviceId }, d);
    expect(at(out, "/results/0/image")).toBe("https://ai.example.org/__avatars__/main");
    expect(d.signerFor).not.toHaveBeenCalled();
    expect(d.workspaceFor).not.toHaveBeenCalled();
  });

  it("touches no collaborator for cards without a handle", async () => {
    const d = deps();
    const card = record(SPEC, { results: [{ title: "x", image: "https://cdn.example.org/x.png" }] });
    expect(await resolveCardsForReader([card], { deviceId: SIGNER.deviceId }, d)).toEqual([card]);
    expect(d.origin).not.toHaveBeenCalled();
    expect(d.signerFor).not.toHaveBeenCalled();
    expect(d.workspaceFor).not.toHaveBeenCalled();
  });

  it("signs for nobody without a paired device, and fails to the placeholder, never to an error", async () => {
    const unsigned = await resolveCardsForReader([record(SPEC, data())], { deviceId: null }, deps());
    expect(at(unsigned[0], "/hero")).toBeNull();
    const failing = await resolveCardsForReader(
      [record(SPEC, data())],
      { deviceId: SIGNER.deviceId },
      deps({ workspaceFor: async () => Promise.reject(new Error("database is locked")) }),
    );
    expect(at(failing[0], "/hero")).toBeNull();
    expect(at(failing[0], "/results/2/image")).toBeNull();
  });
});
