import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dockerfile = readFileSync(new URL("../../Dockerfile", import.meta.url), "utf-8");
// The shipped image is the final stage plus everything it inherits. Slicing
// from the last FROM only sees that stage's own delta, so it missed packages
// installed in the base it derives from once final-runtime was added.
const runtimeStage = dockerfile.slice(dockerfile.indexOf("\nFROM ${EASYCLAW_NODE_IMAGE} AS document-runtime"));

describe("hosted image Python commands", () => {
  it("provides the conventional python command as Python 3", () => {
    expect(runtimeStage).toContain("python3-pip");
    expect(runtimeStage).toContain("python-is-python3");
    // Guards the slice above: the final stage must still derive from that base,
    // or the packages asserted here would not reach the shipped image.
    expect(dockerfile).toMatch(/\nFROM document-runtime AS final-runtime/);
  });
});
