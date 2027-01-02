import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closePlayerOneDb,
  setPlayerOneDbPathForTests,
} from "../../runtime/src/player-one-db/database.js";
import {
  createProject,
  getProject,
} from "../../runtime/src/projects/store.js";
import {
  configureProjectAvatarStorage,
  handleProjectAvatarHttpRequest,
  installImportedProjectAvatar,
  installProjectAvatarImage,
  projectAvatarImagePath,
  readProjectAvatarImage,
  searchProjectIcons,
  setProjectAvatar,
} from "../../runtime/src/projects/avatars.js";

/** The edge a stored project picture is bounded to (`agents/avatar-sizes.ts`). */
const STORED_EDGE = 250;

// `sharp` is the runtime package's dependency, not this folder's, so it is resolved from the runtime's own manifest.
const runtimeRequire = createRequire(new URL("../../runtime/package.json", import.meta.url));

type SharpImage = {
  webp(): SharpImage;
  png(): SharpImage;
  jpeg(): SharpImage;
  gif(): SharpImage;
  withExif(exif: Record<string, Record<string, string>>): SharpImage;
  toBuffer(): Promise<Buffer>;
  metadata(): Promise<{ format?: string; width?: number; height?: number; exif?: Buffer }>;
};
type Sharp = (
  input: Buffer | { create: { width: number; height: number; channels: 3; background: string } },
) => SharpImage;

async function sharpOf(): Promise<Sharp> {
  return runtimeRequire("sharp") as Sharp;
}

const INVALID_PICTURE_MESSAGE = "The picture must be a PNG, JPEG or WebP image of at most 2 MB.";

async function solidWebp(edge: number, withExif = false): Promise<Buffer> {
  const sharp = await sharpOf();
  const image = sharp({ create: { width: edge, height: edge, channels: 3, background: "#4f46e5" } }).webp();
  return await (withExif
    ? image.withExif({ IFD0: { Make: "Camera Co" }, IFD3: { GPSLatitude: "51/1 30/1 0/1", GPSLatitudeRef: "N" } })
    : image
  ).toBuffer();
}

async function metadataOf(bytes: Buffer) {
  return await (await sharpOf())(bytes).metadata();
}

/** A real, small WebP; a project picture is decoded and written again, so a made-up header no longer passes. */
let WEBP: Buffer;

beforeAll(async () => {
  WEBP = await solidWebp(64);
});

class CaptureResponse {
  statusCode = 0;
  headers: Record<string, unknown> = {};
  // `Buffer.alloc` is Buffer<ArrayBuffer>; the parameter of `end` is a plain
  // Buffer (ArrayBufferLike), so the field has to be the wider one.
  body: Buffer = Buffer.alloc(0);

  writeHead(statusCode: number, headers?: Record<string, unknown>) {
    this.statusCode = statusCode;
    this.headers = headers ?? {};
    return this;
  }

  end(body?: string | Buffer) {
    this.body = body === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(body);
    return this;
  }
}

function request(
  method: string,
  url: string,
  body?: Buffer,
  headers: Record<string, string> = {},
): IncomingMessage {
  const req = Readable.from(body ? [body] : []) as unknown as IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = headers;
  return req;
}

function api() {
  return {
    logger: { warn: vi.fn() },
  } as never;
}

let directory = "";

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "project-avatars-test-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  configureProjectAvatarStorage(directory);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  await rm(directory, { recursive: true, force: true });
});

describe("project avatar hosted assets", () => {
  it("stores only a revision in 1p.db and keeps image bytes in the hosted asset directory", async () => {
    const project = createProject({ name: "Hosted" });

    const updated = await installProjectAvatarImage(project.id, WEBP);

    expect(updated.avatar).toMatchObject({ kind: "image" });
    expect("value" in updated.avatar && updated.avatar.value).toMatch(/^[a-z0-9]+-[a-f0-9]{8}$/);
    const kept = await metadataOf(await readFile(projectAvatarImagePath(project.id)));
    expect(kept).toMatchObject({ format: "webp", width: 64, height: 64 });
    expect(JSON.stringify(getProject(project.id))).not.toContain("data:image");
  });

  it("uploads and serves WebP bytes through the existing authenticated avatar route", async () => {
    const project = createProject({ name: "HTTP" });
    const path = `/__avatars__/projects/${project.id}.webp`;
    const preflightResponse = new CaptureResponse();

    expect(await handleProjectAvatarHttpRequest(
      api(),
      request("OPTIONS", path, undefined, {
        origin: "https://ui.example.invalid",
        "access-control-request-method": "PUT",
        "access-control-request-headers": "authorization,content-type",
      }),
      preflightResponse as unknown as ServerResponse,
    )).toBe(true);
    expect(preflightResponse.statusCode).toBe(204);
    expect(preflightResponse.headers["Access-Control-Allow-Origin"]).toBe("*");
    expect(preflightResponse.headers["Access-Control-Allow-Methods"]).toContain("PUT");
    expect(preflightResponse.headers["Access-Control-Allow-Headers"]).toContain("Authorization");

    const uploadResponse = new CaptureResponse();

    expect(await handleProjectAvatarHttpRequest(
      api(),
      request(
        "PUT",
        path,
        WEBP,
        { "content-type": "image/webp", "content-length": String(WEBP.length) },
      ),
      uploadResponse as unknown as ServerResponse,
    )).toBe(true);
    expect(uploadResponse.statusCode).toBe(200);
    expect(uploadResponse.headers["Access-Control-Allow-Origin"]).toBe("*");
    expect(JSON.parse(uploadResponse.body.toString())).toMatchObject({
      project: { id: project.id, avatar: { kind: "image" } },
    });

    const imageResponse = new CaptureResponse();
    await handleProjectAvatarHttpRequest(
      api(),
      request("GET", `/__avatars__/projects/${project.id}.webp?v=revision`),
      imageResponse as unknown as ServerResponse,
    );
    expect(imageResponse.statusCode).toBe(200);
    expect(imageResponse.headers["Access-Control-Allow-Origin"]).toBe("*");
    expect(imageResponse.headers["Content-Type"]).toBe("image/webp");
    expect(imageResponse.headers["Cache-Control"]).toContain("immutable");
    expect(await metadataOf(imageResponse.body)).toMatchObject({ format: "webp", width: 64 });
  });

  it("rejects invalid or oversized uploads without changing the project", async () => {
    const project = createProject({ name: "Guarded" });

    await expect(installProjectAvatarImage(project.id, Buffer.from("not-webp")))
      .rejects.toThrow(INVALID_PICTURE_MESSAGE);
    const oversized = Buffer.alloc(2 * 1024 * 1024 + 1);
    WEBP.subarray(0, 12).copy(oversized);
    await expect(installProjectAvatarImage(project.id, oversized))
      .rejects.toThrow(INVALID_PICTURE_MESSAGE);
    expect(getProject(project.id)?.avatar).toEqual({ kind: "default" });
  });

  it("removes an uploaded image when switching to initials", async () => {
    const project = createProject({ name: "Initials" });
    await installProjectAvatarImage(project.id, WEBP);

    const updated = await setProjectAvatar(project.id, { kind: "initials" });

    expect(updated.avatar).toEqual({ kind: "initials" });
    await expect(readFile(projectAvatarImagePath(project.id))).rejects.toThrow();
  });

  it("searches Iconify only on demand and caches safe SVG assets locally", async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/search")) {
        return { ok: true, json: async () => ({ icons: ["mdi:briefcase-outline"] }) };
      }
      return {
        ok: true,
        json: async () => ({
          prefix: "mdi",
          width: 24,
          height: 24,
          icons: { "briefcase-outline": { body: '<path d="M1 1h22v22H1z"/>' } },
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    expect(await searchProjectIcons("briefcase")).toEqual([
      { name: "mdi:briefcase-outline", label: "Briefcase" },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const iconResponse = new CaptureResponse();
    await handleProjectAvatarHttpRequest(
      api(),
      request("GET", "/__avatars__/project-icons/mdi/briefcase-outline.svg"),
      iconResponse as unknown as ServerResponse,
    );
    expect(iconResponse.statusCode).toBe(200);
    expect(iconResponse.headers["Access-Control-Allow-Origin"]).toBe("*");
    expect(iconResponse.body.toString()).toContain("<svg");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("a project picture is made by this runtime, never kept as it was sent", () => {
  /** The stored file for a project. */
  async function keptFor(projectId: string): Promise<Buffer> {
    return await readFile(projectAvatarImagePath(projectId));
  }

  it("bounds a large picture to the size that may be served without sign-in", async () => {
    const project = createProject({ name: "Big" });

    await installProjectAvatarImage(project.id, await solidWebp(1024));

    expect(await metadataOf(await keptFor(project.id))).toMatchObject({ format: "webp", width: STORED_EDGE });
  });

  it("drops a payload appended after the image: what is kept is only what the decoder drew", async () => {
    const project = createProject({ name: "Trailing" });
    const payload = Buffer.from("<script>alert(1)</script>");

    await installProjectAvatarImage(project.id, Buffer.concat([await solidWebp(64), payload]));

    expect((await keptFor(project.id)).includes(payload)).toBe(false);
  });

  it("keeps no metadata: a photo's location and camera do not survive", async () => {
    const project = createProject({ name: "Photo" });
    const photo = await solidWebp(64, true);
    // Control on the fixture: the input really carries the location.
    expect((await metadataOf(photo)).exif).toBeDefined();

    await installProjectAvatarImage(project.id, photo);

    const kept = await keptFor(project.id);
    expect((await metadataOf(kept)).exif).toBeUndefined();
    expect(kept.includes(Buffer.from("Camera Co"))).toBe(false);
  });

  it("refuses bytes that carry a WebP header and do not decode, and changes nothing", async () => {
    const project = createProject({ name: "Hollow" });
    await installProjectAvatarImage(project.id, WEBP);
    const before = await keptFor(project.id);
    const revision = getProject(project.id)?.avatar;
    const hollow = Buffer.concat([Buffer.from("RIFF\x04\x00\x00\x00WEBP", "binary"), Buffer.from("<svg onload=alert(1)>")]);

    await expect(installProjectAvatarImage(project.id, hollow)).rejects.toThrow(INVALID_PICTURE_MESSAGE);

    expect(await keptFor(project.id)).toEqual(before);
    expect(getProject(project.id)?.avatar).toEqual(revision);
  });

  it("accepts PNG, JPEG and WebP uploads by their bytes regardless of Content-Type and keeps a small WebP", async () => {
    const project = createProject({ name: "Formats" });
    const path = `/__avatars__/projects/${project.id}.webp`;
    const sharp = await sharpOf();
    const png = await sharp({ create: { width: 400, height: 400, channels: 3, background: "#0ea5e9" } }).png().toBuffer();
    const jpeg = await sharp({ create: { width: 400, height: 400, channels: 3, background: "#f59e0b" } }).jpeg().toBuffer();
    const webp = await solidWebp(400);

    for (const [bytes, claimedType] of [
      [png, "image/png"],
      [jpeg, "image/jpeg"],
      [webp, "text/html"],
      [png, "application/octet-stream"],
    ] as const) {
      const response = new CaptureResponse();
      await handleProjectAvatarHttpRequest(
        api(),
        request("PUT", path, bytes, { "content-type": claimedType, "content-length": String(bytes.length) }),
        response as unknown as ServerResponse,
      );
      expect(response.statusCode, claimedType).toBe(200);
      expect(await metadataOf(await keptFor(project.id))).toMatchObject({
        format: "webp",
        width: STORED_EDGE,
        height: STORED_EDGE,
      });
    }
  });

  it("refuses GIF, SVG, HTML and oversized files even when Content-Type claims WebP, with a plain sentence", async () => {
    const project = createProject({ name: "Other" });
    const path = `/__avatars__/projects/${project.id}.webp`;
    const sharp = await sharpOf();
    const gif = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#000" } }).gif().toBuffer();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
    const html = Buffer.from("<html><body>nope</body></html>");

    for (const bytes of [gif, svg, html]) {
      const response = new CaptureResponse();
      await handleProjectAvatarHttpRequest(
        api(),
        request("PUT", path, bytes, { "content-type": "image/webp", "content-length": String(bytes.length) }),
        response as unknown as ServerResponse,
      );
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body.toString())).toEqual({ error: INVALID_PICTURE_MESSAGE });
    }

    const oversized = Buffer.alloc(2 * 1024 * 1024 + 1);
    WEBP.subarray(0, 12).copy(oversized);
    const tooLarge = new CaptureResponse();
    await handleProjectAvatarHttpRequest(
      api(),
      request("PUT", path, oversized, { "content-type": "image/webp" }),
      tooLarge as unknown as ServerResponse,
    );
    expect(tooLarge.statusCode).toBe(413);
    expect(JSON.parse(tooLarge.body.toString())).toEqual({ error: INVALID_PICTURE_MESSAGE });
    expect(getProject(project.id)?.avatar).toEqual({ kind: "default" });
  });

  it("re-encodes an upload over the route, and answers a hollow one with 400", async () => {
    const project = createProject({ name: "Route" });
    const path = `/__avatars__/projects/${project.id}.webp`;
    const payload = Buffer.from("TRAILING-PAYLOAD");
    const body = Buffer.concat([await solidWebp(512), payload]);

    const ok = new CaptureResponse();
    await handleProjectAvatarHttpRequest(
      api(),
      request("PUT", path, body, { "content-type": "image/webp", "content-length": String(body.length) }),
      ok as unknown as ServerResponse,
    );
    expect(ok.statusCode).toBe(200);
    const kept = await keptFor(project.id);
    expect(await metadataOf(kept)).toMatchObject({ width: STORED_EDGE });
    expect(kept.includes(payload)).toBe(false);

    const hollowBody = Buffer.from("RIFF\x04\x00\x00\x00WEBPnonsense", "binary");
    const bad = new CaptureResponse();
    await handleProjectAvatarHttpRequest(
      api(),
      request("PUT", path, hollowBody, { "content-type": "image/webp", "content-length": String(hollowBody.length) }),
      bad as unknown as ServerResponse,
    );
    expect(bad.statusCode).toBe(400);
    expect(await keptFor(project.id)).toEqual(kept);
  });

  it("makes the picture again on the import path too, so a backup or a Move by code cannot bring a payload in", async () => {
    const project = createProject({ name: "Imported" });
    const source = join(directory, "from-archive.webp");
    const payload = Buffer.from("<script>archive</script>");
    await writeFile(source, Buffer.concat([await solidWebp(900, true), payload]));

    await installImportedProjectAvatar(source, project.id);

    const kept = await keptFor(project.id);
    expect(await metadataOf(kept)).toMatchObject({ format: "webp", width: STORED_EDGE });
    expect((await metadataOf(kept)).exif).toBeUndefined();
    expect(kept.includes(payload)).toBe(false);
  });

  it("refuses an imported file that is not a picture and leaves the project's picture as it was", async () => {
    const project = createProject({ name: "Imported bad" });
    await installProjectAvatarImage(project.id, WEBP);
    const before = await keptFor(project.id);
    const source = join(directory, "from-archive-bad.webp");
    await writeFile(source, Buffer.from("RIFF\x04\x00\x00\x00WEBPnot a picture", "binary"));

    await expect(installImportedProjectAvatar(source, project.id)).rejects.toThrow(INVALID_PICTURE_MESSAGE);

    expect(await keptFor(project.id)).toEqual(before);
  });

  it("undoes an import by putting the earlier picture back", async () => {
    const project = createProject({ name: "Undo" });
    await installProjectAvatarImage(project.id, WEBP);
    const before = await keptFor(project.id);
    const source = join(directory, "from-archive-new.webp");
    await writeFile(source, await solidWebp(100));

    const undo = await installImportedProjectAvatar(source, project.id);
    expect(await metadataOf(await keptFor(project.id))).toMatchObject({ width: 100 });
    await undo();

    expect(await keptFor(project.id)).toEqual(before);
  });
});

describe("the headers a project asset is served under", () => {
  async function cachedIcon(): Promise<string> {
    const file = join(directory, "project-icon-cache", "mdi", "home.svg");
    await mkdir(join(directory, "project-icon-cache", "mdi"), { recursive: true });
    await writeFile(file, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M1 1h22v22H1z"/></svg>');
    return "/__avatars__/project-icons/mdi/home.svg";
  }

  it("says nosniff on a picture, for a GET and for a HEAD", async () => {
    const project = createProject({ name: "Headers" });
    await installProjectAvatarImage(project.id, WEBP);

    for (const method of ["GET", "HEAD"]) {
      const response = new CaptureResponse();
      await handleProjectAvatarHttpRequest(
        api(),
        request(method, `/__avatars__/projects/${project.id}.webp`),
        response as unknown as ServerResponse,
      );
      expect(response.statusCode, method).toBe(200);
      expect(response.headers["X-Content-Type-Options"], method).toBe("nosniff");
      expect(response.body.length === 0, method).toBe(method === "HEAD");
    }
  });

  it("gives an icon the policy and nosniff a generated face has, so an SVG opened as a page runs nothing", async () => {
    const path = await cachedIcon();

    for (const method of ["GET", "HEAD"]) {
      const response = new CaptureResponse();
      await handleProjectAvatarHttpRequest(api(), request(method, path), response as unknown as ServerResponse);
      expect(response.statusCode, method).toBe(200);
      expect(response.headers["Content-Type"], method).toBe("image/svg+xml; charset=utf-8");
      expect(response.headers["Content-Security-Policy"], method).toBe("default-src 'none'");
      expect(response.headers["X-Content-Type-Options"], method).toBe("nosniff");
    }
  });

  it("says nosniff on a refusal and on a missing picture too", async () => {
    const project = createProject({ name: "Missing" });
    const missing = new CaptureResponse();
    await handleProjectAvatarHttpRequest(
      api(),
      request("GET", `/__avatars__/projects/${project.id}.webp`),
      missing as unknown as ServerResponse,
    );
    expect(missing.statusCode).toBe(404);
    expect(missing.headers["X-Content-Type-Options"]).toBe("nosniff");

    const refused = new CaptureResponse();
    await handleProjectAvatarHttpRequest(
      api(),
      request("PUT", `/__avatars__/projects/${project.id}.webp`, Buffer.from("<html></html>"), {
        "content-type": "image/webp",
      }),
      refused as unknown as ServerResponse,
    );
    expect(refused.statusCode).toBe(400);
    expect(JSON.parse(refused.body.toString())).toEqual({ error: INVALID_PICTURE_MESSAGE });
    expect(refused.headers["X-Content-Type-Options"]).toBe("nosniff");

    const missingProject = new CaptureResponse();
    await handleProjectAvatarHttpRequest(
      api(),
      request("PUT", "/__avatars__/projects/no-such-project.webp", WEBP, { "content-type": "image/webp" }),
      missingProject as unknown as ServerResponse,
    );
    expect(missingProject.statusCode).toBe(404);
    expect(JSON.parse(missingProject.body.toString())).toEqual({ error: "That project could not be found." });
    expect(missingProject.headers["X-Content-Type-Options"]).toBe("nosniff");
  });
});

describe("served project pictures and icons verify regular files, size, and format", () => {
  it("refuses a symlink, non-WebP file, empty file, or oversized file under project-avatars", async () => {
    const project = createProject({ name: "ReadGuards" });
    const targetPath = projectAvatarImagePath(project.id);
    await mkdir(join(directory, "project-avatars"), { recursive: true });

    // Symlink to a valid WebP elsewhere must not be followed.
    const externalWebp = join(directory, "outside.webp");
    await writeFile(externalWebp, WEBP);
    await symlink(externalWebp, targetPath);
    expect(await readProjectAvatarImage(project.id)).toBeNull();
    const symResp = new CaptureResponse();
    await handleProjectAvatarHttpRequest(
      api(),
      request("GET", `/__avatars__/projects/${project.id}.webp`),
      symResp as unknown as ServerResponse,
    );
    expect(symResp.statusCode).toBe(404);
    await rm(targetPath, { force: true });

    // Non-WebP bytes on disk.
    await writeFile(targetPath, Buffer.from("<html>not a webp</html>"));
    expect(await readProjectAvatarImage(project.id)).toBeNull();

    // Empty file on disk.
    await writeFile(targetPath, Buffer.alloc(0));
    expect(await readProjectAvatarImage(project.id)).toBeNull();

    // Oversized file (> 2 MB) even with WebP header.
    const oversized = Buffer.alloc(2 * 1024 * 1024 + 1);
    WEBP.subarray(0, 12).copy(oversized);
    await writeFile(targetPath, oversized);
    expect(await readProjectAvatarImage(project.id)).toBeNull();
    const bigResp = new CaptureResponse();
    await handleProjectAvatarHttpRequest(
      api(),
      request("GET", `/__avatars__/projects/${project.id}.webp`),
      bigResp as unknown as ServerResponse,
    );
    expect(bigResp.statusCode).toBe(404);
  });

  it("refuses a symlink, unsafe SVG, or oversized file under project-icon-cache", async () => {
    const iconDir = join(directory, "project-icon-cache", "mdi");
    await mkdir(iconDir, { recursive: true });

    const externalSvg = join(directory, "outside.svg");
    await writeFile(externalSvg, '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1v1z"/></svg>');
    const linkIcon = join(iconDir, "linked.svg");
    await symlink(externalSvg, linkIcon);
    const linkResp = new CaptureResponse();
    await handleProjectAvatarHttpRequest(
      api(),
      request("GET", "/__avatars__/project-icons/mdi/linked.svg"),
      linkResp as unknown as ServerResponse,
    );
    expect(linkResp.statusCode).toBe(404);

    const badSvg = join(iconDir, "unsafe.svg");
    await writeFile(badSvg, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const badResp = new CaptureResponse();
    await handleProjectAvatarHttpRequest(
      api(),
      request("GET", "/__avatars__/project-icons/mdi/unsafe.svg"),
      badResp as unknown as ServerResponse,
    );
    expect(badResp.statusCode).toBe(404);

    const bigSvg = join(iconDir, "huge.svg");
    await writeFile(bigSvg, `<svg xmlns="http://www.w3.org/2000/svg">${" ".repeat(260 * 1024)}</svg>`);
    const bigResp = new CaptureResponse();
    await handleProjectAvatarHttpRequest(
      api(),
      request("GET", "/__avatars__/project-icons/mdi/huge.svg"),
      bigResp as unknown as ServerResponse,
    );
    expect(bigResp.statusCode).toBe(404);
  });
});
