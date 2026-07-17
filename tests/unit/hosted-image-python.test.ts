import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dockerfile = readFileSync(new URL("../../Dockerfile", import.meta.url), "utf-8");
const runtimeStage = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));

describe("hosted image Python commands", () => {
  it("provides the conventional python command as Python 3", () => {
    expect(runtimeStage).toContain("python3-pip");
    expect(runtimeStage).toContain("python-is-python3");
  });
});
