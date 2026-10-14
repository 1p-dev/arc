import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closePlayerOneDb,
  setPlayerOneDbPathForTests,
} from "../../runtime/src/player-one-db/database.js";
import { createProject } from "../../runtime/src/projects/store.js";
import {
  configureProjectAvatarStorage,
  ensureProjectIconAssets,
  projectAvatarImagePath,
  readProjectAvatarImage,
  removeProjectAvatarImage,
  setProjectAvatar,
} from "../../runtime/src/projects/avatars.js";

/**
 * CHUNK 13 PIN -- the two path guards.
 *
 * Both a project id and an icon ref are caller-supplied strings that get
 * JOINED INTO A FILESYSTEM PATH, and both arrive from outside: the id off an
 * HTTP route segment, the ref out of an RPC payload and out of a restored
 * backup. `PROJECT_ID_PATTERN` and `ICON_REF_PATTERN` are the only thing
 * between them and an arbitrary write or read, and neither had a test.
 *
 * These are anchored whole-string patterns, so the interesting cases are the
 * ones that pass a naive "contains no dots" check: a traversal segment in the
 * middle, an absolute path, a NUL, and a ref whose prefix is legal but whose
 * name is not.
 */

let directory = "";

const TRAVERSALS = [
  "..",
  "../evil",
  "../../etc/passwd",
  "a/../../b",
  "/etc/passwd",
  "a/b",
  "a\\b",
  "a\0b",
  "a.b",
  "",
  "x".repeat(129),
];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "project-avatar-guards-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  configureProjectAvatarStorage(directory);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  await rm(directory, { recursive: true, force: true });
});

describe("the project-id path guard", () => {
  it("refuses every id that is not a bare slug, on every path-building entry point", () => {
    for (const id of TRAVERSALS) {
      expect(() => projectAvatarImagePath(id), `id ${JSON.stringify(id)}`).toThrow(
        /invalid_project_id/,
      );
    }
  });

  it("refuses them on the read and remove paths too, not just the builder", async () => {
    // These take the id straight to fs.readFile / fs.rm. A guard on the
    // builder alone would still be reached through them, but only because
    // they happen to route through it -- so pin that they do.
    for (const id of ["../../etc/passwd", "a/b"]) {
      await expect(readProjectAvatarImage(id)).rejects.toThrow(/invalid_project_id/);
      await expect(removeProjectAvatarImage(id)).rejects.toThrow(/invalid_project_id/);
    }
  });

  it("accepts the slug shape real project ids actually have", () => {
    // CONTROL: the guard must not be so tight it rejects live data. Project
    // ids are generated as alphanumeric-with-hyphens.
    const project = createProject({ name: "Control" });
    expect(project.id).toMatch(/^[a-zA-Z0-9-]{1,128}$/);
    expect(() => projectAvatarImagePath(project.id)).not.toThrow();
    expect(projectAvatarImagePath(project.id)).toContain(project.id);
    expect(() => projectAvatarImagePath("x".repeat(128))).not.toThrow();
  });

  it("keeps every accepted id inside the avatar directory", () => {
    const project = createProject({ name: "Contained" });
    const path = projectAvatarImagePath(project.id);
    expect(path.startsWith(directory)).toBe(true);
    expect(path).not.toContain("..");
  });
});

describe("the icon-ref path guard", () => {
  it("refuses a ref whose prefix is not one of the three collections", async () => {
    // The prefix becomes a DIRECTORY under the icon cache AND the path of the
    // remote collection fetched, so an unknown prefix is both an unvetted
    // fetch and a new directory. It throws rather than skipping quietly.
    await expect(ensureProjectIconAssets(["evil:thing"])).rejects.toThrow(
      /invalid_project_avatar_icon/,
    );
    await expect(ensureProjectIconAssets(["../../x:y"])).rejects.toThrow(
      /invalid_project_avatar_icon/,
    );
  });

  it("refuses a legal prefix carrying a traversing or malformed name", async () => {
    // The name becomes the FILENAME. Uppercase, dots, slashes and leading or
    // doubled hyphens are all outside the pattern.
    for (const ref of [
      "mdi:../../evil",
      "mdi:a/b",
      "mdi:a.b",
      "mdi:-leading",
      "mdi:trailing-",
      "mdi:double--hyphen",
      "mdi:UPPER",
      "mdi:",
      "mdi",
    ]) {
      await expect(ensureProjectIconAssets([ref]), ref).rejects.toThrow(
        /invalid_project_avatar_icon/,
      );
    }
  });

  it("passes a well-formed ref through to be fetched", async () => {
    // CONTROL: proves the cases above are rejected BY THE GUARD and not
    // because every ref happens to fail. A well-formed ref reaches the fetch;
    // stub it so the test makes no network call.
    // The collection endpoint answers JSON, not raw SVG.
    // Declare the parameters the real call passes: with none declared, the mock's
    // `calls` is a zero-length tuple and reading `calls[0][0]` below does not
    // type-check (TS2493).
    const fetchMock = vi.fn(async (_input: URL | RequestInfo, _init?: RequestInit) =>
      new Response(
        JSON.stringify({
          prefix: "mdi",
          width: 24,
          height: 24,
          icons: { "rocket-launch-outline": { body: "<path d='M0 0h24v24H0z'/>" } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(ensureProjectIconAssets(["mdi:rocket-launch-outline"])).resolves.toEqual([
      "mdi:rocket-launch-outline",
    ]);
    expect(fetchMock).toHaveBeenCalled();
    // And the fetch it makes is scoped to the vetted prefix.
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/mdi.json");
  });

  it("refuses a malformed ref on the avatar-setting path as well", async () => {
    const project = createProject({ name: "Icon" });
    await expect(
      setProjectAvatar(project.id, { kind: "icon", value: "mdi:../../evil" }),
    ).rejects.toThrow();
  });
});
