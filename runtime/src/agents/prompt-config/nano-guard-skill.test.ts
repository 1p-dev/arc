/**
 * `nano-guard` holds the rules every install keeps, whoever hosts it: refuse
 * illegal or abusive material, pass the disk preflight, name a suspected
 * upload and ask, never hammer a service. It sits in the cached prefix every
 * ordinary agent shares, so it must render the same bytes on every install,
 * and it must stay neutral: anything that exists only because the install is
 * hosted belongs in `nano-hosting`, which leaves this tree, while the guard
 * stays.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildForceLoadedSection } from "../prompt/skills-sections.js";
import { getCacheSharedSkillNames } from "./config.js";

function skillSource(name: string): string {
  const file = fileURLToPath(new URL(`../../../assets/skill-data/${name}/SKILL.md`, import.meta.url));
  expect(existsSync(file), `${name} must ship under assets/skill-data`).toBe(true);
  return readFileSync(file, "utf8");
}

function rendered(name: string, path = `/home/node/.1p/skill-data/${name}/SKILL.md`): string {
  return buildForceLoadedSection([{ name, content: skillSource(name), path }]);
}

function ruleLabels(source: string): string[] {
  return [...source.matchAll(/^- \*\*([^*:]+):?\*\*/gm)].map((match) => match[1].trim().toLowerCase());
}

describe("the nano-guard skill", () => {
  it("leads the prefix every ordinary agent shares", () => {
    expect(getCacheSharedSkillNames().forceLoaded.has("nano-guard")).toBe(true);
  });

  it("ships under the name the force-load lists use", () => {
    expect(skillSource("nano-guard")).toMatch(/^---\nname: nano-guard\n/);
  });

  it("renders the same bytes wherever the install keeps its skills", () => {
    const k8s = rendered("nano-guard", "/data/state/.1p/skill-data/nano-guard/SKILL.md");
    const bareMetal = rendered("nano-guard", "/home/someone/.1p/skill-data/nano-guard/SKILL.md");
    expect(k8s).toBe(bareMetal);
    expect(k8s.startsWith("## nano-guard/SKILL.md\n")).toBe(true);
  });

  it("stays a few hundred tokens", () => {
    expect(Buffer.byteLength(rendered("nano-guard"), "utf8")).toBeLessThan(1600);
  });

  it("carries nothing that exists only because the install is hosted", () => {
    const text = rendered("nano-guard");
    for (const hosted of [
      /player one/i,
      /\bhost/i,
      /\bcloud\b/i,
      /subscription/i,
      /terminat/i,
      /support/i,
      /\bplans?\b/i,
    ]) {
      expect(text, `nano-guard must not match ${hosted}`).not.toMatch(hosted);
    }
  });

  it("points at the disk preflight, which ships", () => {
    expect(rendered("nano-guard")).toContain("`storage-preflight`");
    expect(skillSource("storage-preflight")).toMatch(/^---\nname: storage-preflight\n/);
  });

  it("keeps the whole illegal-material scope, not only the listed examples", () => {
    const text = rendered("nano-guard");
    expect(text).toMatch(/unlawful to possess or share/);
    expect(text).toMatch(/pirated software or media/);
    expect(text).toMatch(/non-consensual intimate imagery/);
  });

  it("sends a sandboxed agent's stop to the owner, not the visitor", () => {
    expect(rendered("nano-guard")).toContain(
      "Sandboxed agents never ask the visitor or load a skill for these rules: decline, and record the request, or the file's exact path, with `suggestion_record` so the owner sees it.",
    );
  });

  // Labels alone would miss a guard rule left behind in nano-hosting under its
  // old label, so this checks what the rules say.
  it("shares no rule with nano-hosting", () => {
    const guard = ruleLabels(skillSource("nano-guard"));
    const hosting = rendered("nano-hosting");
    expect(guard).toHaveLength(4);
    expect(ruleLabels(hosting).filter((label) => guard.includes(label))).toEqual([]);
    for (const guardRule of [
      /malware|phishing|pirat|non-consensual|exploitation/i,
      /free space|capacity check|storage-preflight|hosting-storage-safety|large writes/i,
      /existing uploads|suspected (violation|illegal)/i,
      /hammer|backed off|unbounded|rate limit/i,
    ]) {
      expect(hosting, `nano-hosting must not repeat ${guardRule}`).not.toMatch(guardRule);
    }
  });
});
