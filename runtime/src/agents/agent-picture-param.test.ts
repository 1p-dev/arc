/**
 * A picture a parameter names (`agents.create`, `agents.update`, `site_admin`
 * `identity.avatar`, and the one-time move of every agent's picture) is read
 * from a data URL or from inside the agent's own workspace, and nowhere else:
 * the hostile names an agent could put there are refused before a byte is
 * read (AGENTS.md, "Attack what you build").
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AVATAR_MAX_BYTES } from "../shared/avatar-policy.js";
import { readAgentPictureParam } from "./agent-picture-param.js";

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

let root: string;
let workspace: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-picture-param-")));
  workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(root, "secret.png"), ONE_PIXEL_PNG);
  fs.writeFileSync(path.join(workspace, "avatar.png"), ONE_PIXEL_PNG);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a picture parameter", () => {
  it("reads a file inside the workspace, and a data:image URL", async () => {
    expect(await readAgentPictureParam("avatar.png", workspace)).toEqual({ ok: true, bytes: ONE_PIXEL_PNG });
    expect(await readAgentPictureParam(`data:image/png;base64,${ONE_PIXEL_PNG.toString("base64")}`, undefined)).toEqual(
      { ok: true, bytes: ONE_PIXEL_PNG },
    );
  });

  it.each([
    ["a parent path", "../secret.png"],
    ["a deeper parent path", "sub/../../secret.png"],
    ["an absolute path", "/etc/passwd"],
    ["a home path", "~/secret.png"],
    ["the workspace itself", "."],
    ["a backslash parent path", "..\\secret.png"],
  ])("refuses %s", async (_label, value) => {
    const answer = await readAgentPictureParam(value, workspace);
    expect(answer).toMatchObject({ ok: false, error: "invalid_avatar" });
  });

  it("refuses a web address: the runtime fetches nothing somebody names here", async () => {
    for (const value of ["https://example.com/a.png", "http://169.254.169.254/latest"]) {
      expect(await readAgentPictureParam(value, workspace)).toMatchObject({ ok: false, error: "invalid_avatar" });
    }
  });

  it("refuses a link out of the workspace, symbolic or not followed", async () => {
    fs.symlinkSync(path.join(root, "secret.png"), path.join(workspace, "face.png"));
    expect(await readAgentPictureParam("face.png", workspace)).toMatchObject({ ok: false });
    fs.mkdirSync(path.join(root, "elsewhere"));
    fs.writeFileSync(path.join(root, "elsewhere", "face.png"), ONE_PIXEL_PNG);
    fs.symlinkSync(path.join(root, "elsewhere"), path.join(workspace, "dir"));
    expect(await readAgentPictureParam("dir/face.png", workspace)).toMatchObject({ ok: false });
  });

  it("refuses a file larger than an avatar may be", async () => {
    fs.writeFileSync(path.join(workspace, "huge.png"), Buffer.alloc(AVATAR_MAX_BYTES + 1));
    expect(await readAgentPictureParam("huge.png", workspace)).toMatchObject({ ok: false, error: "invalid_avatar" });
  });

  it("refuses a data URL over the upload cap, and one that is not an image", async () => {
    const big = Buffer.alloc(2 * 1024 * 1024 + 1).toString("base64");
    expect(await readAgentPictureParam(`data:image/png;base64,${big}`, workspace)).toMatchObject({ ok: false });
    expect(await readAgentPictureParam("data:text/html;base64,PHNjcmlwdD4=", workspace)).toMatchObject({ ok: false });
  });

  it.skipIf(process.platform === "win32")("refuses a named pipe at once rather than waiting on it", async () => {
    execFileSync("mkfifo", [path.join(workspace, "pipe.png")]);
    const answer = await Promise.race([
      readAgentPictureParam("pipe.png", workspace),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 2000)),
    ]);
    expect(answer).not.toBe("hung");
    expect(answer).toMatchObject({ ok: false });
  });

  it("refuses a missing file and a file with no workspace to read it from", async () => {
    expect(await readAgentPictureParam("missing.png", workspace)).toMatchObject({ ok: false });
    expect(await readAgentPictureParam("avatar.png", undefined)).toMatchObject({ ok: false });
  });
});
