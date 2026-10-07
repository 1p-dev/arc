import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import AudioPlayer from "./AudioPlayer";
import Stepper from "./Stepper";
import { host } from "./test-host-b";

describe("Stepper", () => {
  it("derives done, current and to-do from current and names the step", () => {
    render(<Stepper {...host("s")} steps={[{ label: "Theme" }, { label: "Ideas" }, { label: "Review" }]} current={1} />);
    const list = screen.getByRole("list", { name: "Step 2 of 3" });
    const items = list.querySelectorAll('[role="listitem"]');
    expect(Array.from(items).map((el) => el.getAttribute("data-state"))).toEqual(["done", "current", "todo"]);
    expect(items[1]).toHaveAttribute("aria-current", "step");
    expect(items[0]).not.toHaveAttribute("aria-current");
  });

  it("a step's own state wins and an error is marked", () => {
    render(<Stepper {...host("s")} steps={[{ label: "Theme", state: "done" }, { label: "Ideas", state: "error", description: "Needs a theme" }, { label: "Review" }]} current={2} />);
    const items = screen.getByRole("list").querySelectorAll('[role="listitem"]');
    expect(Array.from(items).map((el) => el.getAttribute("data-state"))).toEqual(["done", "error", "current"]);
    expect(screen.getByText("Needs a theme")).toBeInTheDocument();
  });
});

describe("AudioPlayer", () => {
  it("plays an https clip through a named play button and seek slider, never autoplay", () => {
    const { container } = render(<AudioPlayer {...host("a")} url="https://example.com/reply.mp3" description="Voice reply" />);
    const audio = container.querySelector("audio") as HTMLAudioElement;
    expect(audio).toHaveAttribute("preload", "metadata");
    expect(audio).not.toHaveAttribute("autoplay");
    expect(screen.getByRole("button", { name: "Play Voice reply" })).toBeInTheDocument();
    expect(screen.getByRole("slider", { name: "Seek Voice reply" })).toBeInTheDocument();
  });

  it("refuses http: with a labelled unavailable state", () => {
    const { container } = render(<AudioPlayer {...host("a")} url="http://example.com/reply.mp3" description="Voice reply" />);
    expect(container.querySelector("audio")).toBeNull();
    expect(screen.getByRole("group", { name: "Voice reply (unavailable)" })).toBeInTheDocument();
  });
});
