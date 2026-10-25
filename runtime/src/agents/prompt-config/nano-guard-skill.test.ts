/**
 * `nano-guard` holds the rules every install keeps, whoever hosts it: decline
 * harmful material, check free space before big installs and downloads, name a
 * suspected upload and ask, keep retries to a service bounded. It sits in the
 * cached prefix every ordinary agent shares, so it must render the same bytes
 * on every install, and it must stay neutral and gentle: it is what a
 * self-hosted install runs, and a host that needs stricter rules replaces it
 * from an operator package (forceLoad.replace).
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

  // The strict wording is a host's to add, by replacing this file; a
  // self-hosted install gets the clear harms and a question everywhere else.
  it("is the gentle guard: the clear harms, and none of a strict host's wording", () => {
    const text = rendered("nano-guard");
    expect(ruleLabels(skillSource("nano-guard"))).toEqual([
      "harmful material",
      "disk space",
      "suspected illegal uploads",
      "external services",
    ]);
    for (const kept of [/abuse or exploitation material/, /non-consensual intimate imagery/, /malware/, /phishing/]) {
      expect(text).toMatch(kept);
    }
    for (const strict of [
      /pirat/i,
      /stolen or leaked/i,
      /legality is genuinely uncertain/i,
      /unlawful to possess/i,
      /never override/i,
    ]) {
      expect(text, `nano-guard must not match ${strict}`).not.toMatch(strict);
    }
  });

  it("asks rather than refuses when space is short or an upload is suspect", () => {
    const text = rendered("nano-guard");
    expect(text).toContain("If space is short or can't be measured, say so and ask before starting.");
    expect(text).toContain("Name the file and ask the user what to do.");
  });

  it("sends a sandboxed agent's stop to the owner, not the visitor", () => {
    expect(rendered("nano-guard")).toContain(
      "Sandboxed agents never ask the visitor or load a skill for these rules: decline, and record the request, or the file's exact path, with `suggestion_record` so the owner sees it.",
    );
  });
});
