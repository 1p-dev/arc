import { Readable } from "node:stream";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  installProjectAvatarImage,
  projectAvatarImagePath,
  searchProjectIcons,
  setProjectAvatar,
} from "../../runtime/src/projects/avatars.js";

const WEBP = Buffer.from("RIFF\x04\x00\x00\x00WEBP", "binary");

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
    expect(await readFile(projectAvatarImagePath(project.id))).toEqual(WEBP);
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
    expect(imageResponse.body).toEqual(WEBP);
  });

  it("rejects invalid or oversized uploads without changing the project", async () => {
    const project = createProject({ name: "Guarded" });

    await expect(installProjectAvatarImage(project.id, Buffer.from("not-webp")))
      .rejects.toThrow("invalid_project_avatar_image");
    const oversized = Buffer.alloc(2 * 1024 * 1024 + 1);
    WEBP.copy(oversized);
    await expect(installProjectAvatarImage(project.id, oversized))
      .rejects.toThrow("project_avatar_too_large");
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
