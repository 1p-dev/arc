import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import Image from "./Image";
import { isSafeMediaUrl } from "./shared-b";
import { host } from "./test-host-b";

describe("Image", () => {
  it("draws an https picture lazily with its description as alt text", () => {
    const { container } = render(<Image {...host("i")} url="https://example.com/room.jpg" description="Room at the Lindenhof" />);
    const img = screen.getByRole("img", { name: "Room at the Lindenhof" });
    expect(img.tagName).toBe("IMG");
    expect(img).toHaveAttribute("loading", "lazy");
    expect(container.querySelector(".uc-img-box")).toBeInTheDocument();
  });

  it("covers its box as a header picture, whatever fit it was given, and keeps the fit it was given otherwise (ruling 59)", () => {
    for (const fit of ["contain", "fill", "scaleDown", "none", undefined] as const) {
      const { container, unmount } = render(<Image {...host("i")} url="https://example.com/logo.jpg" description="Logo" variant="header" fit={fit} />);
      expect((container.querySelector("img") as HTMLImageElement).style.objectFit, String(fit)).toBe("cover");
      unmount();
    }
    const { container } = render(<Image {...host("i")} url="https://example.com/logo.jpg" description="Logo" variant="mediumFeature" fit="contain" />);
    expect((container.querySelector("img") as HTMLImageElement).style.objectFit).toBe("contain");
  });

  it("refuses http: and draws nothing for it", () => {
    const { container } = render(<Image {...host("i")} url="http://example.com/room.jpg" description="Room" />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.innerHTML).toBe("");
  });

  it("refuses an SVG, whatever the protocol, and draws nothing for it", () => {
    const { container } = render(<Image {...host("i")} url="https://example.com/logo.svg?x=1" description="Logo" />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.innerHTML).toBe("");
  });

  it("refuses data:, javascript: and protocol-relative sources, and accepts a same-origin path", () => {
    expect(isSafeMediaUrl("data:image/png;base64,AAAA")).toBe(false);
    expect(isSafeMediaUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeMediaUrl("//evil.example/a.png")).toBe(false);
    expect(isSafeMediaUrl("/__files__/photo.png?token=1")).toBe(true);
    expect(isSafeMediaUrl("/__avatars__/agent.svg")).toBe(false);
    expect(isSafeMediaUrl("https://example.com/a.PNG")).toBe(true);
    expect(isSafeMediaUrl("")).toBe(false);
  });

  it("draws nothing once its picture fails to load (a 404 or a blocked host): no grey box, no alt text block", () => {
    for (const url of ["https://images.example.com/missing.png", "https://blocked.example/room.png"]) {
      const { container, unmount } = render(<Image {...host("i")} url={url} description="La Falconeria, the terrace" variant="smallFeature" />);
      const img = container.querySelector("img") as HTMLImageElement;
      expect(img).not.toBeNull();
      fireEvent.error(img);
      expect(container.innerHTML).toBe("");
      expect(screen.queryByText("La Falconeria, the terrace")).toBeNull();
      unmount();
    }
  });

  it("draws nothing for an item with no picture at all, at every variant: no placeholder box (DECISIONS 73)", () => {
    for (const variant of ["icon", "avatar", "smallFeature", "mediumFeature", "largeFeature", "header"] as const) {
      for (const url of ["", "  ", undefined as never]) {
        const { container, unmount } = render(<Image {...host("i")} url={url} description="No picture" variant={variant} />);
        expect(container.innerHTML, `${variant} ${JSON.stringify(url)}`).toBe("");
        unmount();
      }
    }
  });
});
