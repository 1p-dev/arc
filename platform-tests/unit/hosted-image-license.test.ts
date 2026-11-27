import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dockerfile = readFileSync(new URL("../../Dockerfile", import.meta.url), "utf-8");
const dockerignore = readFileSync(new URL("../../.dockerignore", import.meta.url), "utf-8");
const finalStageIndex = dockerfile.lastIndexOf("\nFROM ");
const finalStage = finalStageIndex >= 0 ? dockerfile.slice(finalStageIndex) : dockerfile;

function collectFinalStageContextCopySources(stageText: string): Set<string> {
  const sources = new Set<string>();
  for (const rawLine of stageText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!/^COPY\s+/i.test(line)) {
      continue;
    }
    const parts = line.slice(4).trim().split(/\s+/);
    const positionalParts = parts.filter((part) => !part.startsWith("--"));
    // Ignore COPY --from=<stage> ... because LICENSE and NOTICE live in the build context.
    if (parts.some((part) => part.startsWith("--from="))) {
      continue;
    }
    // The final argument is the destination; every preceding non-flag argument is a source path.
    for (const src of positionalParts.slice(0, -1)) {
      sources.add(src);
    }
  }
  return sources;
}

describe("hosted image licence and notice files", () => {
  it("keeps LICENSE, NOTICE, and runtime/LICENSE in the repository and build context", () => {
    for (const relPath of ["LICENSE", "NOTICE", "runtime/LICENSE"]) {
      expect(existsSync(new URL(`../../${relPath}`, import.meta.url))).toBe(true);
    }
    const ignoreLines = dockerignore
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
    expect(ignoreLines).not.toContain("LICENSE");
    expect(ignoreLines).not.toContain("NOTICE");
    expect(ignoreLines).not.toContain("runtime/LICENSE");
  });

  it("copies LICENSE, NOTICE, and runtime/LICENSE into the final runtime image", () => {
    expect(finalStage).toMatch(/\nFROM document-runtime AS final-runtime/);
    const copiedSources = collectFinalStageContextCopySources(finalStage);
    expect(copiedSources.has("LICENSE")).toBe(true);
    expect(copiedSources.has("NOTICE")).toBe(true);
    expect(copiedSources.has("runtime/LICENSE")).toBe(true);
  });
});
