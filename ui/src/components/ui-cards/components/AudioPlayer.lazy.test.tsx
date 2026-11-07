/** @vitest-environment jsdom */
// The audio player draws from a chunk of its own (AudioPlayer.tsx, loaded by audio-lazy.tsx as a list of files is), so
// the cards chunk keeps its room under the gate. While the chunk loads the card holds the player's row, busy and
// empty, then the player draws in its place. The module is counted as it loads.
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const loads = vi.hoisted(() => ({ count: 0 }));
vi.mock("./AudioPlayer", async (importOriginal) => {
  loads.count += 1;
  return importOriginal();
});

import { registryB } from "../registry-b";
import AudioPlayer from "./audio-lazy";
import { host } from "./test-host";
import { topRules } from "./test-styles";

const rule = (selector: string) => topRules().find((entry) => entry.selector === selector)?.body ?? "";

describe("the audio player's own chunk", () => {
  it("is what the registry draws for AudioPlayer", () => {
    expect(registryB.AudioPlayer).toBe(AudioPlayer);
  });

  it("holds the player's 44 px row while it loads, then draws the player in its place", async () => {
    expect(loads.count).toBe(0);
    const { container } = render(<AudioPlayer {...host({ id: "a" })} url="https://example.com/reply.mp3" description="Voice reply" />);
    const holder = container.querySelector("[data-loading]");
    expect(holder).toHaveClass("uc-audio");
    expect(holder).toHaveAttribute("aria-busy", "true");
    expect(holder).toBeEmptyDOMElement();
    expect(rule(".ui-card .uc-audio")).toMatch(/height: 44px/);
    expect(await screen.findByRole("button", { name: "Play Voice reply" })).toBeInTheDocument();
    expect(container.querySelector("[data-loading]")).toBeNull();
    expect(loads.count).toBe(1);
  });
});
