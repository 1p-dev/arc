import { describe, expect, it, vi } from "vitest";

import { drawFavicon, type FaviconDrawDeps } from "./draw-favicon";
import type { FaviconFace } from "./favicon-face";

/**
 * jsdom has no canvas, so these draw on a recording stand-in: each canvas
 * remembers what was painted on it, and its PNG names that, so a test can
 * tell a picture from an initials badge. A canvas that a picture from a host
 * without CORS was drawn on refuses to export, as a browser's does.
 */
type Painted = { pictures: string[]; texts: string[] };

function fakeDeps({
  failToLoad = [],
  taints = [],
}: { failToLoad?: string[]; taints?: string[] } = {}): FaviconDrawDeps {
  const createCanvas = () => {
    const painted: Painted = { pictures: [], texts: [] };
    let tainted = false;
    const ctx = {
      save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), arc: vi.fn(), closePath: vi.fn(), clip: vi.fn(),
      fillRect: vi.fn(),
      drawImage: (img: { src?: string }) => {
        if (img.src) painted.pictures.push(img.src);
        if (img.src && taints.includes(img.src)) tainted = true;
      },
      fillText: (text: string) => painted.texts.push(text),
      measureText: () => ({ width: 20, actualBoundingBoxAscent: 20, actualBoundingBoxDescent: 0 }),
    };
    return {
      width: 64,
      height: 64,
      getContext: () => ctx,
      toDataURL: () => {
        if (tainted) throw new DOMException("The canvas has been tainted", "SecurityError");
        return `data:image/png;painted=${encodeURIComponent(JSON.stringify(painted))}`;
      },
    } as unknown as HTMLCanvasElement;
  };
  return {
    createCanvas,
    loadImage: async (url) => {
      if (failToLoad.includes(url)) throw new Error("load error");
      return { src: url, width: 128, height: 128, naturalWidth: 128, naturalHeight: 128 } as never;
    },
    lucideSvgUrl: async () => "data:image/svg+xml,glyph",
  };
}

function painted(href: string | null): Painted {
  expect(href).toMatch(/^data:image\/png;painted=/);
  return JSON.parse(decodeURIComponent(href!.split("painted=")[1]!)) as Painted;
}

const agentFace: FaviconFace = {
  lead: { kind: "picture", urls: ["/__avatars__/betsy.png", "/__avatars__/generated/betsy?v=1"] },
  initials: { text: "B", fill: "#e0e7ff", ink: "#4338ca" },
};

describe("drawing an agent's face into the tab icon", () => {
  it("draws the agent's own picture when it can", async () => {
    expect(painted(await drawFavicon(agentFace, fakeDeps()))).toEqual({ pictures: ["/__avatars__/betsy.png"], texts: [] });
  });

  it("swaps in the face the UI swaps in when the picture fails to load", async () => {
    const href = await drawFavicon(agentFace, fakeDeps({ failToLoad: ["/__avatars__/betsy.png"] }));
    expect(painted(href).pictures).toEqual(["/__avatars__/generated/betsy?v=1"]);
  });

  it("falls back to the initials when no picture loads", async () => {
    const href = await drawFavicon(agentFace, fakeDeps({ failToLoad: agentFace.lead!.kind === "picture" ? agentFace.lead.urls : [] }));
    expect(painted(href)).toEqual({ pictures: [], texts: ["B"] });
  });

  it("falls back to the initials when the pictures would taint the canvas", async () => {
    const urls = agentFace.lead!.kind === "picture" ? agentFace.lead.urls : [];
    const href = await drawFavicon(agentFace, fakeDeps({ taints: urls }));
    expect(painted(href)).toEqual({ pictures: [], texts: ["B"] });
  });
});

describe("drawing a project's icon into the tab icon", () => {
  it("falls back to the initials when the served icon fails to load", async () => {
    const face: FaviconFace = {
      lead: { kind: "glyph", url: "/__avatars__/project-icons/mdi/rocket.svg", fill: "#262523", ink: "#FCFCFA" },
      initials: { text: "DP", fill: "#e0e7ff", ink: "#4338ca" },
    };
    const href = await drawFavicon(face, fakeDeps({ failToLoad: ["/__avatars__/project-icons/mdi/rocket.svg"] }));
    expect(painted(href).texts).toEqual(["DP"]);
  });
});
