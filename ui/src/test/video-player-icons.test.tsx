/** @vitest-environment jsdom */

import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const captured = vi.hoisted(() => ({ options: null as Record<string, unknown> | null }));

vi.mock("plyr-react", () => ({
  Plyr: (props: { options: Record<string, unknown> }) => {
    captured.options = props.options;
    return null;
  },
}));

import VideoPlayer from "@/components/workspace/viewers/VideoPlayer";

// The control UI's CSP allows connect-src 'self' only, so a sprite fetched
// from Plyr's CDN never loads and every control button renders blank.
describe("VideoPlayer icons", () => {
  it("loads Plyr's icon sprite from the bundle, not from a CDN", () => {
    render(<VideoPlayer mime="video/mp4" directUrl="/files/promo.mp4" content="" />);

    const iconUrl = captured.options?.iconUrl;
    expect(typeof iconUrl).toBe("string");
    expect(iconUrl as string).not.toMatch(/^(https?:)?\/\//);
    expect(iconUrl as string).toMatch(/plyr-icons.*\.svg/);
    expect(captured.options?.controls).toContain("fullscreen");
  });
});
