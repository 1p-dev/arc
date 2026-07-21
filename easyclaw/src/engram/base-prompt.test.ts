import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyEngramAssets } from "../../scripts/copy-engram-assets.js";
import { readEngramBasePromptFromRoot } from "./base-prompt.js";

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
  it("copies the canonical prompt into the deployed dist tree", async () => {
    const root = await temporaryRoot();
    const source = path.join(root, "assets", "engram", "base-prompt.md");
    const destination = path.join(root, "dist", "assets", "engram", "base-prompt.md");
    await fs.mkdir(path.dirname(source), { recursive: true });
    await fs.writeFile(source, "# Canonical Engram prompt\n", "utf8");

    await copyEngramAssets({ source, destination });

    await expect(fs.readFile(destination, "utf8")).resolves.toBe("# Canonical Engram prompt\n");
  });

  it("loads the prompt from a dist-only bare-metal installation", async () => {
    const root = await temporaryRoot();
    const deployedPrompt = path.join(root, "dist", "assets", "engram", "base-prompt.md");
    await fs.mkdir(path.dirname(deployedPrompt), { recursive: true });
    await fs.writeFile(deployedPrompt, "# Deployed Engram prompt\n", "utf8");

    expect(readEngramBasePromptFromRoot(root)).toBe("# Deployed Engram prompt");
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
