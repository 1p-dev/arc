// Where the coordinator prompt templates are read from.
//
// This is the half of the move that a unit test would otherwise never see. The
// plugin inlined these templates into its bundle through an esbuild define; the
// runtime reads them off disk. The image ships `dist/` and NOT `assets/`, so a
// template that is only in `assets/` is a file the running runtime cannot open
// -- and the failure would surface as every coordinator spawn throwing, in
// production, with nothing red beforehand.
//
// So: the reader is driven against both root shapes, the copy script that puts
// the files in `dist/` is exercised, and the package's own build is asserted to
// run it.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  copyJobPromptAssets,
  getJobPromptAssetPaths,
} from "../../../scripts/copy-job-prompt-assets.js";
import { JOB_PROMPT_ASSET_DIR, readJobPromptAssetFromRoot } from "./prompt.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "job-prompt-assets-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeAsset(where: "source" | "dist", name: string, text: string): void {
  const dir =
    where === "source"
      ? path.join(root, JOB_PROMPT_ASSET_DIR)
      : path.join(root, "dist", JOB_PROMPT_ASSET_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${name}.md`), text);
}

describe("readJobPromptAssetFromRoot", () => {
  it("reads from the source tree when running from source", async () => {
    writeAsset("source", "coordinator-system", "from source");
    await expect(readJobPromptAssetFromRoot(root, "coordinator-system")).resolves.toBe(
      "from source",
    );
  });

  it("reads from dist in a built runtime -- the only copy the image has", async () => {
    writeAsset("dist", "coordinator-system", "from dist");
    await expect(
      readJobPromptAssetFromRoot(root, "coordinator-system", { preferDist: true }),
    ).resolves.toBe("from dist");
  });

  it("prefers the half it was told to, when both exist", async () => {
    writeAsset("source", "coordinator-resume", "from source");
    writeAsset("dist", "coordinator-resume", "from dist");

    await expect(readJobPromptAssetFromRoot(root, "coordinator-resume")).resolves.toBe(
      "from source",
    );
    await expect(
      readJobPromptAssetFromRoot(root, "coordinator-resume", { preferDist: true }),
    ).resolves.toBe("from dist");
  });

  it("falls back to the other half rather than failing", async () => {
    // A source checkout with a stale dist, or an image whose assets/ survived:
    // either way, one copy is enough.
    writeAsset("dist", "coordinator-system", "only dist");
    await expect(readJobPromptAssetFromRoot(root, "coordinator-system")).resolves.toBe("only dist");
  });

  it("names the template it could not find", async () => {
    await expect(readJobPromptAssetFromRoot(root, "coordinator-system")).rejects.toThrow(
      "job_prompt_asset_unavailable:coordinator-system",
    );
  });

  it("returns the bytes untouched -- these are prompt bytes, not prose", async () => {
    const exact = "﻿# Title\n\n  trailing spaces  \n\n\n";
    writeAsset("source", "coordinator-system", exact);
    await expect(readJobPromptAssetFromRoot(root, "coordinator-system")).resolves.toBe(exact);
  });
});

describe("the copy into dist", () => {
  it("puts both templates where a built runtime looks, byte for byte", async () => {
    writeAsset("source", "coordinator-system", "system template");
    writeAsset("source", "coordinator-resume", "resume template");

    await copyJobPromptAssets(getJobPromptAssetPaths(root));

    await expect(
      readJobPromptAssetFromRoot(root, "coordinator-system", { preferDist: true }),
    ).resolves.toBe("system template");
    await expect(
      readJobPromptAssetFromRoot(root, "coordinator-resume", { preferDist: true }),
    ).resolves.toBe("resume template");
  });

  it("refuses to ship an empty template", async () => {
    writeAsset("source", "coordinator-system", "   \n");
    writeAsset("source", "coordinator-resume", "fine");

    await expect(copyJobPromptAssets(getJobPromptAssetPaths(root))).rejects.toThrow(
      /Job prompt asset is empty: coordinator-system\.md/,
    );
  });
});

describe("the package ships them", () => {
  it("carries both real templates in assets/jobs", () => {
    for (const name of ["coordinator-system", "coordinator-resume"]) {
      const text = readFileSync(
        path.join(packageRoot, JOB_PROMPT_ASSET_DIR, `${name}.md`),
        "utf-8",
      );
      expect(text.trim().length).toBeGreaterThan(0);
    }
  });

  it("runs the copy in BOTH build scripts, because only dist/ reaches the image", () => {
    // `files` ships assets/ to npm, but the Dockerfile copies dist/ and nothing
    // else. A build that skipped this step would produce an image whose
    // coordinator cannot start.
    const pkg = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf-8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.build).toContain("scripts/copy-job-prompt-assets.ts");
    expect(pkg.scripts["build:docker"]).toContain("scripts/copy-job-prompt-assets.ts");
  });
});
