import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyEngramAssets, getEngramAssetPaths } from "../../scripts/copy-engram-assets.js";
import {
  ENGRAM_NEW_SPACE_CLEANUP_MARKER,
  readEngramBasePromptFromRoot,
  readEngramCleanupPromptFromRoot,
  writeContractRequiresEngramCleanup,
} from "./base-prompt.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

async function temporaryRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-engram-prompt-"));
  temporaryRoots.push(root);
  return root;
}

describe("Engram base prompt packaging", () => {
  it("recognises only the exact first-line cleanup marker", () => {
    expect(
      writeContractRequiresEngramCleanup(
        `\uFEFF${ENGRAM_NEW_SPACE_CLEANUP_MARKER}\r\n\r\n# Writing`,
      ),
    ).toBe(true);
    expect(
      writeContractRequiresEngramCleanup(
        `# Writing\n\nThis file explains ${ENGRAM_NEW_SPACE_CLEANUP_MARKER}.`,
      ),
    ).toBe(false);
    expect(writeContractRequiresEngramCleanup(`${ENGRAM_NEW_SPACE_CLEANUP_MARKER} later`)).toBe(
      false,
    );
  });

  it("copies both canonical prompt assets into the deployed dist tree", async () => {
    const root = await temporaryRoot();
    const paths = getEngramAssetPaths(root);
    expect(paths.map(({ source }) => path.basename(source))).toEqual([
      "base-prompt.md",
      "engram-clean.md",
    ]);
    await fs.mkdir(path.dirname(paths[0]!.source), { recursive: true });
    await fs.writeFile(paths[0]!.source, "# Canonical Engram prompt\n", "utf8");
    await fs.writeFile(paths[1]!.source, "# Canonical cleanup prompt\n", "utf8");

    await copyEngramAssets(paths);

    await expect(fs.readFile(paths[0]!.destination, "utf8")).resolves.toBe(
      "# Canonical Engram prompt\n",
    );
    await expect(fs.readFile(paths[1]!.destination, "utf8")).resolves.toBe(
      "# Canonical cleanup prompt\n",
    );
  });

  it("loads the prompt from a dist-only bare-metal installation", async () => {
    const root = await temporaryRoot();
    const deployedPrompt = path.join(root, "dist", "assets", "engram", "base-prompt.md");
    await fs.mkdir(path.dirname(deployedPrompt), { recursive: true });
    await fs.writeFile(deployedPrompt, "# Deployed Engram prompt\n", "utf8");

    expect(readEngramBasePromptFromRoot(root)).toBe("# Deployed Engram prompt");
  });

  it("loads cleanup instructions from a dist-only bare-metal installation", async () => {
    const root = await temporaryRoot();
    const deployedPrompt = path.join(root, "dist", "assets", "engram", "engram-clean.md");
    await fs.mkdir(path.dirname(deployedPrompt), { recursive: true });
    await fs.writeFile(deployedPrompt, "# Deployed cleanup prompt\n", "utf8");

    expect(readEngramCleanupPromptFromRoot(root)).toBe("# Deployed cleanup prompt");
  });

  it("prefers the staged prompt in a deployed package with stale source assets", async () => {
    const root = await temporaryRoot();
    const sourcePrompt = path.join(root, "assets", "engram", "base-prompt.md");
    const deployedPrompt = path.join(root, "dist", "assets", "engram", "base-prompt.md");
    await fs.mkdir(path.dirname(sourcePrompt), { recursive: true });
    await fs.mkdir(path.dirname(deployedPrompt), { recursive: true });
    await fs.writeFile(sourcePrompt, "# Stale source prompt\n", "utf8");
    await fs.writeFile(deployedPrompt, "# Current deployed prompt\n", "utf8");

    expect(readEngramBasePromptFromRoot(root, { preferDist: true })).toBe(
      "# Current deployed prompt",
    );
  });
});
