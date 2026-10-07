import { render, screen } from "@testing-library/react";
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
    expect(container.querySelector(".uicb-img-box")).toBeInTheDocument();
  });

  it("refuses http:", () => {
    const { container } = render(<Image {...host("i")} url="http://example.com/room.jpg" description="Room" />);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("img", { name: "Room" }).classList.contains("uicb-img-placeholder")).toBe(true);
  });

  it("refuses an SVG, whatever the protocol", () => {
    const { container } = render(<Image {...host("i")} url="https://example.com/logo.svg?x=1" description="Logo" />);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("img", { name: "Logo" })).toBeInTheDocument();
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

  it("falls back to a labelled placeholder when there is no description", () => {
    render(<Image {...host("i")} url="http://example.com/x.png" />);
    expect(screen.getByRole("img", { name: "Image unavailable" })).toBeInTheDocument();
  });
});
