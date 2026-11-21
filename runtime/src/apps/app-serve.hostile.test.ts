import { linkSync, mkdirSync, renameSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APP_SERVE_MAX_FILE_BYTES } from "./app-file-read.js";
import { appServeHarness } from "./app-serve.test-helpers.js";
import { PROJECT_A, tempAppRoots, writeAppFolder } from "./apps.test-helpers.js";
import { resolveAppDir } from "./folders.js";
import type { AppRef } from "./types.js";

/**
 * A project app's folder is the agent's to write, so serving it is a file read an agent can race. Every request
 * here tries to reach a file outside the app's folder, or a file that only looks like it is inside: none may be
 * answered with the outside file's bytes.
 */

const OUTSIDE_BYTES = "BYTES-FROM-OUTSIDE-THE-APP";
const BOARD: AppRef = { source: "project", projectId: PROJECT_A, name: "board" };

let fixture: ReturnType<typeof tempAppRoots>;
let outside: string;
let appDir: string;

beforeEach(() => {
  fixture = tempAppRoots();
  outside = path.join(fixture.base, "outside");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "secret.txt"), OUTSIDE_BYTES);
  writeFileSync(path.join(outside, "index.html"), `<html><head></head>${OUTSIDE_BYTES}</html>`);
  writeFileSync(path.join(outside, "1p.json"), `{"gateway":"${OUTSIDE_BYTES}"}`);
  mkdirSync(path.join(outside, "js"));
  writeFileSync(path.join(outside, "js", "app.js"), OUTSIDE_BYTES);
  // A file beside the app inside the workspace, which the app is not either.
  writeFileSync(path.join(fixture.workspace(PROJECT_A), "secret.txt"), OUTSIDE_BYTES);
  appDir = writeAppFolder(fixture.project(PROJECT_A), "board");
  mkdirSync(path.join(appDir, "js"));
  writeFileSync(path.join(appDir, "js", "app.js"), "ok()");
});

afterEach(() => fixture.done());

function expectNoSecret(served: { status: number; body?: Buffer } | null, label: string): void {
  expect(served, label).not.toBeNull();
  expect(served?.status, label).not.toBe(200);
  expect(served?.body?.toString() ?? "", label).not.toContain(OUTSIDE_BYTES);
}

describe("serving an app refuses paths that leave its folder", () => {
  it("refuses traversal raw, percent-encoded, double-encoded and with backslashes", async () => {
    const harness = appServeHarness(fixture.roots);
    const { instanceId } = harness.open(BOARD);
    for (const rest of [
      "/../secret.txt",
      "/../../outside/secret.txt",
      "/js/../../secret.txt",
      "/%2e%2e/secret.txt",
      "/%2E%2E%2Fsecret.txt",
      "/..%2fsecret.txt",
      "/%252e%252e/secret.txt",
      "/%252e%252e%252fsecret.txt",
      "/%25252e%25252e/secret.txt",
      "/..\\secret.txt",
      "/%5c..%5csecret.txt",
      "/js%5c..%5c..%5csecret.txt",
      "//etc/passwd",
      `/${encodeURIComponent(path.join(outside, "secret.txt"))}`,
      "/C:/Windows/win.ini",
      "/index.html%00.png",
      "/./index.html",
      "/js//app.js",
      "/%E0%A4%A",
    ]) {
      const served = await harness.get(instanceId, rest);
      expectNoSecret(served, rest);
      expect(served?.status, rest).toBe(400);
    }
  });

  it("refuses dot files and secret-bearing names: .env, .git, .npmrc, .ssh, any dot folder", async () => {
    writeFileSync(path.join(appDir, ".env"), `TOKEN=${OUTSIDE_BYTES}`);
    mkdirSync(path.join(appDir, ".git"));
    writeFileSync(path.join(appDir, ".git", "config"), OUTSIDE_BYTES);
    writeFileSync(path.join(appDir, ".npmrc"), OUTSIDE_BYTES);
    mkdirSync(path.join(appDir, ".hidden"));
    writeFileSync(path.join(appDir, ".hidden", "x.js"), OUTSIDE_BYTES);
    const harness = appServeHarness(fixture.roots);
    const { instanceId } = harness.open(BOARD);
    for (const rest of [
      "/.env",
      "/.env.local",
      "/.git/config",
      "/.npmrc",
      "/.ssh/id_ed25519",
      "/.hidden/x.js",
      "/%2eenv",
      "/js/.env",
    ]) {
      const served = await harness.get(instanceId, rest);
      expectNoSecret(served, rest);
      expect(served?.status, rest).toBe(400);
    }
  });

  it("does not follow a link out, as a file or as a folder, nor serve a hard link to a store outside", async () => {
    symlinkSync(path.join(outside, "secret.txt"), path.join(appDir, "linked.txt"));
    symlinkSync(outside, path.join(appDir, "linked-folder"));
    symlinkSync(path.join(fixture.workspace(PROJECT_A), "secret.txt"), path.join(appDir, "beside.txt"));
    linkSync(path.join(outside, "1p.json"), path.join(appDir, "config.json"));
    const harness = appServeHarness(fixture.roots);
    const { instanceId } = harness.open(BOARD);
    for (const rest of ["/linked.txt", "/linked-folder/secret.txt", "/linked-folder/", "/beside.txt", "/config.json"]) {
      const served = await harness.get(instanceId, rest);
      expectNoSecret(served, rest);
      expect(served?.status, rest).toBe(404);
    }
  });

  it("refuses a file past the size cap before reading a byte of it, a sparse one included", async () => {
    const big = path.join(appDir, "big.js");
    writeFileSync(big, "");
    truncateSync(big, APP_SERVE_MAX_FILE_BYTES + 1);
    const harness = appServeHarness(fixture.roots);
    const { instanceId } = harness.open(BOARD);
    const served = await harness.get(instanceId, "/big.js");
    expect(served?.status).toBe(413);
    expect(served?.body?.length ?? 0).toBeLessThan(100);
  });

  it("does not follow the app's folder swapped for a link out between its check and the file's open", async () => {
    // The check (`resolveAppDir`) passes on the real folder; the swap lands before the file is opened.
    let swapped = false;
    const harness = appServeHarness(fixture.roots, {
      resolveDir: async (ref) => {
        const checked = await resolveAppDir(ref, fixture.roots);
        if (!swapped) {
          renameSync(appDir, `${appDir}-moved`);
          symlinkSync(outside, appDir);
          swapped = true;
        }
        return checked;
      },
    });
    const { instanceId } = harness.open(BOARD);
    // The first request is checked before the swap and opened after it; the later ones meet the link at the check.
    for (const rest of ["/", "/index.html", "/secret.txt", "/js/app.js"]) {
      const served = await harness.get(instanceId, rest);
      expectNoSecret(served, rest);
    }
    expect(swapped).toBe(true);
  });

  it("does not follow a folder inside the app swapped for a link out between the check and the open", async () => {
    const harness = appServeHarness(fixture.roots, {
      resolveDir: async (ref) => {
        const checked = await resolveAppDir(ref, fixture.roots);
        renameSync(path.join(appDir, "js"), path.join(appDir, "js-moved"));
        symlinkSync(path.join(outside, "js"), path.join(appDir, "js"));
        return checked;
      },
    });
    const { instanceId } = harness.open(BOARD);
    const served = await harness.get(instanceId, "/js/app.js");
    expectNoSecret(served, "/js/app.js");
    expect(served?.status).toBe(404);
  });

  it("refuses an apps folder that is itself a link out, at the check", async () => {
    const harness = appServeHarness(fixture.roots);
    const { instanceId } = harness.open(BOARD);
    renameSync(fixture.project(PROJECT_A), `${fixture.project(PROJECT_A)}-moved`);
    mkdirSync(path.join(outside, "board"));
    writeFileSync(path.join(outside, "board", "index.html"), OUTSIDE_BYTES);
    symlinkSync(outside, fixture.project(PROJECT_A));
    const served = await harness.get(instanceId, "/");
    expectNoSecret(served, "/");
    expect(served?.status).toBe(410);
  });

  it("serves only the app its instance was minted for: another app's files are not reachable by path", async () => {
    writeAppFolder(fixture.project(PROJECT_A), "other");
    writeFileSync(path.join(fixture.project(PROJECT_A), "other", "index.html"), OUTSIDE_BYTES);
    const harness = appServeHarness(fixture.roots);
    const { instanceId } = harness.open(BOARD);
    for (const rest of ["/../other/index.html", "/%2e%2e%2fother%2findex.html"]) {
      expectNoSecret(await harness.get(instanceId, rest), rest);
    }
  });
});
