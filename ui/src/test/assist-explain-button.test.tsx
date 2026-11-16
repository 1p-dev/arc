import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { globSync } from "node:fs";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";

const openWithPrompt = vi.fn();

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt, activeDefinition: { prompts: [] } }),
}));

describe("AssistExplainButton", () => {
  it("opens the panel with the page's question", () => {
    openWithPrompt.mockClear();
    render(<AssistExplainButton prompt="Explain what workspaces are." />);

    fireEvent.click(screen.getByRole("button", { name: /explain more/i }));

    // The page asks what the thing is; the button asks what Player One can do about
    // it, because an explanation the operator cannot act on stops half way.
    expect(openWithPrompt).toHaveBeenCalledWith(
      expect.stringContaining("Explain what workspaces are."),
      undefined,
    );
    expect(openWithPrompt).toHaveBeenCalledWith(
      expect.stringContaining("what you can do for me here"),
      undefined,
    );
  });

  it("carries the shine class so the affordance is noticed", () => {
    render(<AssistExplainButton prompt="Explain this page.">Tell me more</AssistExplainButton>);
    expect(screen.getByRole("button", { name: /tell me more/i })).toHaveClass("assist-shine");
  });

  // The idle-render rule: anything mounted this long must animate on the
  // compositor only. A background-position sweep -- the usual way to write a
  // shine -- repaints every frame on the main thread, which is exactly the
  // defect that cost a day-long chat ~19ms per frame.
  it("shines with compositor-only properties and yields to reduced motion", () => {
    const css = readFileSync("src/index.css", "utf8");
    const keyframes = css.slice(
      css.indexOf("@keyframes assist-shine-sweep"),
      css.indexOf(".assist-shine {"),
    );
    expect(keyframes).not.toBe("");
    for (const property of ["background-position", "box-shadow", "filter", "left:", "width:"]) {
      expect(keyframes).not.toContain(property);
    }
    expect(keyframes).toContain("transform");
    expect(keyframes).toContain("opacity");

    const reduced = css.slice(css.indexOf(".assist-shine::after"));
    expect(reduced).toMatch(/prefers-reduced-motion: reduce\)\s*\{\s*\.assist-shine::after\s*\{\s*animation: none/);
  });

  it("is the only definition of the assist pill", () => {
    // The affordance has two legitimate shapes -- explain this page, and hand
    // this task over -- but one styling. A file wearing the shine without
    // taking it from AssistPrompt is a third copy waiting to drift.
    // Tests are filtered by path here rather than by globSync's `exclude`,
    // which Node calls with directory paths only ("src/test", no trailing
    // slash), so a test that names the class to pin it counted as a copy.
    const offenders = globSync("src/**/*.tsx")
      .filter((file) => !file.includes("/test/"))
      .filter((file) => !file.endsWith("site-assist/AssistPrompt.tsx"))
      .filter((file) => readFileSync(file, "utf8").includes("assist-shine"))
      .filter((file) => !/from "@\/site-assist\/AssistPrompt"/.test(readFileSync(file, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("takes a 44px press on a touch screen and still draws a 32px pill", () => {
    // jsdom matches no (pointer: coarse) query and lays nothing out, so the arithmetic is pinned here and the
    // gallery shooters measure the press on a phone: the box grows to 44px (h-11) with a 6px transparent border
    // all round, the paint stays in the 32px padding box, and -6px margins keep the row's layout at 32px.
    render(<AssistExplainButton prompt="Explain this page." />);
    const coarse = screen.getByRole("button", { name: /explain more/i }).className.split(/\s+/)
      .filter((c) => c.startsWith("[@media(pointer:coarse)]:"))
      .map((c) => c.replace("[@media(pointer:coarse)]:", ""));
    expect(coarse).toEqual(
      expect.arrayContaining(["h-11", "border-[6px]", "border-transparent", "bg-clip-padding", "-m-1.5", "px-[13px]"]),
    );
  });

  it("keeps every pill the same height", () => {
    const src = readFileSync("src/site-assist/AssistPrompt.tsx", "utf8");
    const pill = src.slice(src.indexOf("export const ASSIST_PILL_CLASS"), src.indexOf("interface AssistExplainButtonProps"));
    expect(pill).toContain("h-8");
    // A vertical padding here instead of a height is what let three copies of
    // this pill end up at three different heights beside each other.
    expect(pill).not.toContain("py-");
  });
});
