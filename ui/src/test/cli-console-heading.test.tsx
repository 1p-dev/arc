/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CliConsole } from "@/components/assistant-ui/thread/activity";

describe("the console panel's heading", () => {
  const KEY = ["ghp", "a1B2c3D4e5F6".repeat(3)].join("_");

  it("names the command, on one line and cut to its length", () => {
    render(<CliConsole command={`npm run\n  build ${"x ".repeat(60)}`} result="ok" />);
    expect(screen.getByTitle(/^npm run build x/).textContent).toHaveLength(80);
  });

  it.each([
    ["whole", `deploy ${KEY} now`, "deploy ****** now"],
    ["where the heading is cut", `deploy ${"x ".repeat(30)}${KEY}`, `deploy ${"x ".repeat(30)}******`],
  ])("masks a key, %s, in its words and its tooltip", (_where, command, shown) => {
    const { container } = render(<CliConsole command={command} result="ok" />);
    expect(screen.getByTitle(shown).textContent).toBe(shown);
    expect(container.innerHTML).not.toContain("ghp_");
  });
});
