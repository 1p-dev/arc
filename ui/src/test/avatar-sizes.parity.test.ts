import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AVATAR_CROP_EDGE } from "@/lib/avatar-sizes";

/**
 * The crop dialog saves an avatar at the size the runtime keeps an agent's picture at
 * (`runtime/src/agents/avatar-sizes.ts`, `AGENT_PICTURE_MAX_EDGE`). The UI cannot import across the wire, so it
 * keeps a copy (`lib/avatar-sizes.ts`); this fails when the copy drifts.
 */
const source = readFileSync("../runtime/src/agents/avatar-sizes.ts", "utf8");

describe("the avatar crop size", () => {
  it("is the size the runtime keeps an agent's picture at", () => {
    const runtimeEdge = /export const AGENT_PICTURE_MAX_EDGE\s*=\s*(\d+)/.exec(source)?.[1];
    expect(runtimeEdge, "the runtime's constant was not found").toBeDefined();
    expect(AVATAR_CROP_EDGE).toBe(Number(runtimeEdge));
  });
});
