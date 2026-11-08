import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// A selected visual reference drives the first build: website-builder owns the
// inspect -> brief -> implement -> render -> compare -> correct -> present loop,
// and the skills around it route to that loop instead of restating it. The
// behaviour itself is judged by evals/agent/website-reference-fidelity.test.ts;
// this file pins where each rule lives.

const skillsDir = join(__dirname, "../../runtime/assets/skills");
const read = (name: string) => readFileSync(join(skillsDir, name, "SKILL.md"), "utf-8");

const builder = read("website-builder");
const refero = read("refero-styles");
const frontend = read("frontend-design");
const sourceBrowser = read("webdesign-source-browser");

const LOOP_HEADING = "## Building from a selected reference";

describe("website reference skills", () => {
  it("website-builder owns the reference loop, in order", () => {
    const start = builder.indexOf(LOOP_HEADING);
    expect(start).toBeGreaterThan(-1);
    const section = builder.slice(start, builder.indexOf("\n## ", start + LOOP_HEADING.length));
    const steps = [
      "**Inspect.**",
      "**Visual brief.**",
      "**Implement.**",
      "**Render.**",
      "**Compare.**",
      "**Correct.**",
      "**Present.**",
    ];
    const positions = steps.map((step) => section.indexOf(step));
    expect(positions.every((position) => position > -1)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(section).toContain("before writing any site code");
    expect(section).toContain("without stopping for approval between steps");
  });

  it("treats the screenshot as evidence and labels as supporting notes", () => {
    expect(builder).toContain("The screenshot is the evidence.");
    expect(builder).toContain("when they disagree with the picture, the picture wins");
    expect(refero).toContain("Name each style by its refero name and caption.");
    expect(refero).toContain("wins when they disagree");
  });

  it("lets a selected reference outrank the push for boldness", () => {
    expect(frontend).toContain("**A selected reference sets the direction.**");
    expect(frontend).toContain("unless a selected reference already sets it, commit to a BOLD aesthetic direction");
    expect(builder).toContain("applies only to the choices the reference leaves open");
    // The duplicated boldness bullets in website-builder were the conflict.
    expect(builder).not.toContain("**Bold aesthetic direction**");
  });

  it("keeps the default AI fonts out unless a reference uses one, and then warns", () => {
    expect(frontend).toContain("use none of them for display or body text");
    for (const face of ["Inter", "Space Grotesk", "Instrument Serif", "Playfair Display"]) {
      expect(frontend).toContain(face);
    }
    expect(frontend).toContain("font list and variety below apply only to the choices it leaves open");
    expect(frontend).toContain(
      "A selected reference set in one of these faces may keep it, and you tell the operator in one line that the face is widely read as AI-made",
    );
    // refero-styles' token template no longer hard-codes those faces as stand-ins.
    expect(refero).not.toMatch(/--font-(sans|serif): "(Inter|DM Sans|Playfair Display)"/);
    expect(refero).toContain("chosen under `frontend-design`'s font rule");
  });

  it("carries the exact reference and the latest pick through the brief and delegation", () => {
    expect(builder).toContain("exact screenshot URL (or file path) and the source page URL");
    expect(builder).toContain("the latest confirmed choice replaces the earlier one");
    expect(builder).toContain("Each option's data carries its screenshot URL and source page URL");
    expect(builder).toContain("that includes its exact screenshot URL, source page URL and visual brief");
    expect(refero).toContain("the new style's screenshot and page URLs replace the old ones");
  });

  it("gathers the brief on a picker card it composes, opening with six styles", () => {
    // The picker is a ui_show card the agent designs; no recipe covers it, and a hosted page is not the way.
    expect(builder).toContain("as a card you compose yourself under `ui-cards`");
    expect(builder).toContain("No recipe covers it: do not ask `ui_show` for one");
    expect(builder).toContain('skills_load({ skills: ["ui-cards", "refero-styles", "frontend-design"] })');
    expect(builder).not.toContain('PlayerOne.reply("Brief ready"');
    // Six styles, matching refero-styles' default six.
    expect(builder).toContain("**Style shortlist** — six mood-board thumbnails");
  });

  it("adapts the design language without a fake app, and restructures when a restyle needs it", () => {
    expect(builder).toContain("a fake application built to imitate the screenshot is wrong");
    expect(builder).toContain("change the markup and layout, not only colours and fonts");
  });

  it("separates visual comparison from functional checks and discloses a missing comparison", () => {
    expect(builder).toContain("only this comparison does");
    expect(builder).toContain("Report visual fidelity and functional correctness separately");
    expect(builder).toContain("do not describe it as matching the reference");
  });

  it("routes to website-builder instead of restating the loop", () => {
    for (const skill of [refero, frontend, sourceBrowser]) {
      expect(skill).toContain("`website-builder`");
      expect(skill).not.toContain(LOOP_HEADING);
      expect(skill).not.toContain("reference-brief.md");
    }
  });
});
