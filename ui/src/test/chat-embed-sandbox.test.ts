import { describe, expect, it } from "vitest";
import { chatEmbedSandbox } from "@/lib/chat-embed-sandbox";

// An agent's reply can embed an <iframe>. This origin's storage holds the device's signing key (1p-dev/arc#61), so an
// embed served from this site runs with an opaque origin, except a hosted site, which the runtime serves from an
// address of its own or sandboxed; an embed of another site keeps its origin.
const PAGE = "https://tenant.example";
const GATEWAY = "https://gateway.example";
const sandbox = (src: unknown) => chatEmbedSandbox(src, [PAGE, GATEWAY], `${PAGE}/chat/1`);

describe("a chat embed's sandbox", () => {
  it("keeps another site's origin, which a video player or a map needs", () => {
    expect(sandbox("https://www.youtube.com/embed/x")).toBe("allow-scripts allow-same-origin");
    expect(sandbox("//maps.example/embed")).toBe("allow-scripts allow-same-origin");
  });

  it("never keeps this site's origin, relative or absolute, on the page's host or the gateway's", () => {
    for (const src of [
      "/__jobs__/workspace-file?workspaceId=ws&path=charts/x.svg",
      "/api/anything",
      "chat/2",
      `${PAGE}/`,
      `${GATEWAY}/__avatars__/main`,
      "/__files__/../__jobs__/x",
      "/__files__/%2e%2e/api",
      "/__filesX/abc/",
    ]) {
      expect(sandbox(src), src).toBe("allow-scripts");
    }
  });

  it("leaves a hosted site to the runtime, which serves it from an address of its own or sandboxed", () => {
    expect(sandbox("/__files__/0f1e2d3c4b5a69788796a5b4c3d2e1f0/")).toBe("allow-scripts allow-same-origin");
    expect(sandbox(`${GATEWAY}/__files__/0f1e2d3c4b5a69788796a5b4c3d2e1f0/page.html`)).toBe("allow-scripts allow-same-origin");
  });

  it("still keeps this site's origin from an embed before the gateway's address is known", () => {
    expect(chatEmbedSandbox("/__jobs__/x", [PAGE], `${PAGE}/chat/1`)).toBe("allow-scripts");
    expect(chatEmbedSandbox("https://www.youtube.com/embed/x", [PAGE], `${PAGE}/chat/1`)).toBe("allow-scripts allow-same-origin");
  });

  it("is opaque for no source, an empty one or one that does not parse", () => {
    for (const src of [undefined, "", "   ", 42, "http://[bad"]) {
      expect(sandbox(src), String(src)).toBe("allow-scripts");
    }
  });
});
