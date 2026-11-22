// The generated face is served by this instance, never by a third party: a
// bare path of ours on the avatar route, the same one for the same seed, with
// the runtime's version in it. The brand mark, a harness's mark and the
// anonymous person keep their places in front of it.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PERSON_AVATAR_URL, getAgentAvatarFallback, getAgentAvatarUrl, setGatewayBaseUrl } from "@/lib/agentAvatar";
import { PLAYER_ONE_MARK_DATA_URI } from "@/lib/player-one-mark";
import { GENERATED_FACE_PATH_PREFIX, GENERATED_FACE_VERSION, generatedFacePath } from "@/lib/generated-face";

describe("the generated face", () => {
  it("is a path of ours on the avatar route, carrying the style's version", () => {
    const face = getAgentAvatarFallback({ id: "planner" });
    expect(face).toBe(`/__avatars__/generated/planner?v=${GENERATED_FACE_VERSION}`);
    expect(getAgentAvatarUrl({ id: "planner" })).toBe(face);
  });

  it("is the same face for the same seed, and another for another seed", () => {
    expect(getAgentAvatarFallback({ id: "planner" })).toBe(getAgentAvatarFallback({ id: "planner" }));
    expect(getAgentAvatarFallback({ id: "planner" })).not.toBe(getAgentAvatarFallback({ id: "writer" }));
    // Seeded as before: the id, else the name; encoded so any seed is one segment.
    expect(getAgentAvatarFallback({ name: "Writer" })).toBe(generatedFacePath("Writer"));
    expect(generatedFacePath("a2a:peer_1:agent:Help/er")).toBe(
      `${GENERATED_FACE_PATH_PREFIX}/a2a%3Apeer_1%3Aagent%3AHelp%2Fer?v=${GENERATED_FACE_VERSION}`,
    );
  });

  it("is asked of the gateway when the page is not on the runtime's origin", () => {
    setGatewayBaseUrl("https://gateway.example");
    try {
      expect(getAgentAvatarFallback({ id: "planner" })).toBe(
        `https://gateway.example/__avatars__/generated/planner?v=${GENERATED_FACE_VERSION}`,
      );
    } finally {
      setGatewayBaseUrl("");
    }
  });

  it("stays behind the brand mark, a harness's mark and the anonymous person", () => {
    expect(getAgentAvatarFallback({ id: "main" })).toBe(PLAYER_ONE_MARK_DATA_URI);
    expect(getAgentAvatarFallback({ id: "claude" })).toBe("/harness-logos/claude.svg");
    expect(getAgentAvatarFallback({ id: "contact:c1", person: true })).toBe(PERSON_AVATAR_URL);
  });

  it("names the version and the route the runtime serves", () => {
    const runtime = readFileSync("../runtime/src/agents/generated-avatar.ts", "utf8");
    expect(runtime).toContain(`export const GENERATED_AVATAR_VERSION = "${GENERATED_FACE_VERSION}";`);
    expect(runtime).toContain(`export const GENERATED_AVATAR_URL_PREFIX = "${GENERATED_FACE_PATH_PREFIX}";`);
  });

  it("is never asked of an external host anywhere in the UI source", () => {
    const root = join(__dirname, "..");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== "test") walk(path);
        } else if (/\.(ts|tsx)$/.test(name) && readFileSync(path, "utf8").includes("dicebear.com")) {
          offenders.push(path);
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
