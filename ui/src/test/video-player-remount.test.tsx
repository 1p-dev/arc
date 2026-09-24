/** @vitest-environment jsdom */

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// Stand-in for Plyr's wrap(): after mount it moves React's <video> into a new
// container inserted where the <video> was, exactly as the real player does.
vi.mock("plyr-react", async () => {
  const React = await import("react");
  return {
    Plyr: () => {
      const ref = React.useRef<HTMLVideoElement>(null);
      React.useLayoutEffect(() => {
        const media = ref.current;
        const parent = media?.parentNode;
        if (!media || !parent) return;
        const container = document.createElement("div");
        container.className = "plyr";
        parent.insertBefore(container, media);
        container.appendChild(media);
      }, []);
      return <video ref={ref} />;
    },
  };
});

import VideoPlayer from "@/components/workspace/viewers/VideoPlayer";

describe("VideoPlayer remount", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("swaps to a new signed URL without React tripping over Plyr's moved <video>", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { rerender, container } = render(
      <VideoPlayer mime="video/mp4" directUrl="/files/promo.mp4?sig=one" content="" />,
    );

    expect(() =>
      rerender(<VideoPlayer mime="video/mp4" directUrl="/files/promo.mp4?sig=two" content="" />),
    ).not.toThrow();
    expect(container.querySelectorAll(".plyr video")).toHaveLength(1);
  });
});
