// The generated face is drawn in the page, never fetched: a data URI, the
// same one for the same seed on every call, and no request to any host. The
// brand mark, a harness's mark and the anonymous person keep their places in
// front of it.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const render = vi.hoisted(() => ({ count: 0 }));

vi.mock("@dicebear/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dicebear/core")>();
  return {
    ...actual,
    createAvatar: (...args: Parameters<typeof actual.createAvatar>) => {
      render.count++;
      return actual.createAvatar(...args);
    },
  };
});

import { PERSON_AVATAR_URL, getAgentAvatarFallback, getAgentAvatarUrl } from "@/lib/agentAvatar";
import { EASY_MARK_DATA_URI } from "@/lib/easy-mark";
import { generatedFaceDataUri } from "@/lib/generated-face";

function svgOf(uri: string): string {
  return decodeURIComponent(uri.slice(uri.indexOf(",") + 1));
}

describe("the generated face", () => {
  it("is a data URI with an SVG in it, never a URL", () => {
    const uri = getAgentAvatarFallback({ id: "planner" });
    expect(uri).toMatch(/^data:image\/svg\+xml/);
    const svg = svgOf(uri);
    expect(svg).toMatch(/^<svg[\s>]/);
    // Nothing in it that a browser would load: no embedded image, no link out.
    expect(svg).not.toMatch(/<image\b/);
    expect(svg).not.toMatch(/href="https?:/);
    expect(getAgentAvatarUrl({ id: "planner" })).toBe(uri);
  });

  it("is the same face for the same seed, and another for another seed", () => {
    expect(getAgentAvatarFallback({ id: "planner" })).toBe(getAgentAvatarFallback({ id: "planner" }));
    expect(getAgentAvatarFallback({ id: "planner" })).not.toBe(getAgentAvatarFallback({ id: "writer" }));
    // Seeded as before: the id, else the name.
    expect(getAgentAvatarFallback({ name: "Writer" })).toBe(generatedFaceDataUri("Writer"));
  });

  it("renders each seed once", () => {
    const before = render.count;
    generatedFaceDataUri("seed-rendered-once");
    generatedFaceDataUri("seed-rendered-once");
    getAgentAvatarFallback({ id: "seed-rendered-once" });
    expect(render.count - before).toBe(1);
  });

  it("stays behind the brand mark, a harness's mark and the anonymous person", () => {
    expect(getAgentAvatarFallback({ id: "main" })).toBe(EASY_MARK_DATA_URI);
    expect(getAgentAvatarFallback({ id: "claude" })).toBe("/claude-logo.png");
    expect(getAgentAvatarFallback({ id: "contact:c1", person: true })).toBe(PERSON_AVATAR_URL);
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
