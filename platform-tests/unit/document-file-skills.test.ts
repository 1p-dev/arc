import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "../..");
const indexBuilder = readFileSync(join(root, "runtime/scripts/build-skills-index.mjs"), "utf8");

const children = [
  "document-design",
  "markitdown",
  "pandoc",
  "pdf-create",
  "pdf-edit",
  "pdf-forms",
  "pdf-qa",
  "pitch-deck-writing",
  "pptx-files",
  "presentation-qa",
];

describe("PDF and presentation skill graph", () => {
  it("exposes the format routers and pdf-read to skill search, and keeps the rest hidden", () => {
    expect(existsSync(join(root, "runtime/assets/skills/pdf/SKILL.md"))).toBe(true);
    expect(existsSync(join(root, "runtime/assets/skills/presentations/SKILL.md"))).toBe(true);
    // pdf-read joined the searchable library on 2026-11-08 (Frank) so a
    // read-this-PDF brief finds it in one search; the other leaves stay
    // behind their router.
    expect(existsSync(join(root, "runtime/assets/skills/pdf-read/SKILL.md"))).toBe(true);
    expect(existsSync(join(root, "runtime/assets/skill-data/pdf-read/SKILL.md"))).toBe(false);
    expect(indexBuilder).not.toContain('"pdf-read"');
    for (const name of children) {
      expect(existsSync(join(root, "runtime/assets/skill-data", name, "SKILL.md")), name).toBe(true);
      expect(existsSync(join(root, "runtime/assets/skills", name, "SKILL.md")), name).toBe(false);
    }
  });

  it("retires global leaves that would shadow hidden children", () => {
    for (const name of ["markitdown", "pandoc", "nano-pdf", "pitch-deck-writing"]) {
      expect(indexBuilder).toContain(`"${name}"`);
      expect(existsSync(join(root, "runtime/assets/skills", name, "SKILL.md"))).toBe(false);
    }
  });

  it("keeps design customer-led and requires render-led QA", () => {
    const design = readFileSync(join(root, "runtime/assets/skill-data/document-design/SKILL.md"), "utf8");
    const pdf = readFileSync(join(root, "runtime/assets/skills/pdf/SKILL.md"), "utf8");
    const presentations = readFileSync(join(root, "runtime/assets/skills/presentations/SKILL.md"), "utf8");
    expect(design).toContain("Player One branding and Player One UI styling are not defaults");
    expect(design).toContain(
      "Supplied template, brand guide, existing file, assets, and reference examples",
    );
    expect(pdf).toContain("load `pdf-qa`");
    expect(presentations).toContain("load `presentation-qa`");
  });

  it("bakes and smoke-tests the essential document runtime", () => {
    const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("AS document-runtime");
    expect(dockerfile).toContain(
      "libreoffice-impress libreoffice-draw libreoffice-writer libreoffice-calc",
    );
    expect(dockerfile).toContain("pandoc weasyprint imagemagick");
    expect(dockerfile).toContain("poppler-utils qpdf ocrmypdf tesseract-ocr");
    expect(dockerfile).toContain("COPY services/player-one-docs /opt/player-one-docs");
    expect(dockerfile).toContain("node /opt/player-one-docs/test/smoke.mjs");
  });
});
