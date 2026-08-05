import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  getCompactionAssetPaths,
  type CompactionAssetPath,
} from "../../scripts/copy-compaction-assets.js";
import {
  COMPACTION_PROMPT_ASSET_FILENAMES,
  compactionAssetRelativePaths,
  readCompactionPromptAsset,
  readCompactionPromptAssetFromRoot,
  renderPromptTemplate,
  templatePlaceholders,
  type CompactionPromptAssetFilename,
} from "./compaction-prompt-assets.js";
import { renderCanonicalCompactionSystemInstruction } from "./compaction-prompt.js";

const CHECKPOINT_TEMPLATE: CompactionPromptAssetFilename = "checkpoint-instructions.md";

/** Every placeholder the renderer supplies, and nothing else. */
const RENDERER_PLACEHOLDERS = [
  "PURPOSE_MARKER",
  "CHECKPOINT_HEADINGS",
  "CHECKPOINT_TARGET_TOKENS",
  "VARIANT_INSTRUCTION",
  "SUMMARY_FOCUS",
  "ADDITIONAL_INSTRUCTIONS",
];

describe("compaction prompt assets", () => {
  it("ships every asset the loader asks for, non-empty", () => {
    for (const filename of COMPACTION_PROMPT_ASSET_FILENAMES) {
      expect(readCompactionPromptAsset(filename).length).toBeGreaterThan(0);
    }
  });

  // The committed template must be renderable. A hand-edit on a live box is the
  // operator's deliberate power and fails loudly; a broken template in the repo
  // would strand every compaction on every tenant.
  it("the shipped template declares exactly the placeholders the renderer supplies", () => {
    const placeholders = templatePlaceholders(readCompactionPromptAsset(CHECKPOINT_TEMPLATE));
    expect(placeholders.toSorted()).toEqual(RENDERER_PLACEHOLDERS.toSorted());
  });

  // The build copies a hard-coded list into dist/, and the runtime image ships
  // dist/ ONLY. An asset added to one list and not the other is invisible to
  // every type-check and every test that reads from source -- it fails first in
  // a tenant image.
  it("the build copy list matches the loader's asset list", () => {
    const copied = getCompactionAssetPaths().map((asset: CompactionAssetPath) =>
      path.basename(asset.source),
    );
    expect(copied.toSorted()).toEqual([...COMPACTION_PROMPT_ASSET_FILENAMES].toSorted());
  });

  it("copies to the dist path the loader reads when running from dist", () => {
    for (const asset of getCompactionAssetPaths("/root")) {
      const relative = compactionAssetRelativePaths(
        path.basename(asset.source) as CompactionPromptAssetFilename,
      );
      expect(asset.destination).toBe(path.join("/root", relative.dist));
    }
  });
});

describe("prompt template rendering", () => {
  it("substitutes upper-case placeholders and leaves the citation example alone", () => {
    const rendered = renderPromptTemplate({
      template: 'Say {GREETING}.\n- <fact> {"fromEntryId":"a","toEntryId":"b"}',
      values: { GREETING: "hello" },
      label: "test",
    });
    expect(rendered).toBe('Say hello.\n- <fact> {"fromEntryId":"a","toEntryId":"b"}');
  });

  it("collapses the gap left by an empty placeholder", () => {
    const rendered = renderPromptTemplate({
      template: "before\n\n{OPTIONAL}\n\nafter",
      values: { OPTIONAL: "" },
      label: "test",
    });
    expect(rendered).toBe("before\n\nafter");
  });

  it("rejects a placeholder the renderer cannot fill", () => {
    expect(() =>
      renderPromptTemplate({ template: "{TYPO}", values: { REAL: "x" }, label: "sample.md" }),
    ).toThrow(/unknown_placeholder:sample\.md:TYPO/u);
  });

  it("rejects a template that dropped a required placeholder", () => {
    expect(() =>
      renderPromptTemplate({ template: "no tokens", values: { REAL: "x" }, label: "sample.md" }),
    ).toThrow(/missing_placeholder:sample\.md:REAL/u);
  });
});

describe("compaction prompt asset lookup", () => {
  function withTempRoot(run: (root: string) => void): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-assets-"));
    try {
      run(root);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  function writeAsset(root: string, relativePath: string, contents: string): void {
    const target = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents, "utf8");
  }

  it("prefers dist over source when running from a packaged build", () => {
    withTempRoot((root) => {
      const paths = compactionAssetRelativePaths(CHECKPOINT_TEMPLATE);
      writeAsset(root, paths.source, "from source");
      writeAsset(root, paths.dist, "from dist");
      expect(
        readCompactionPromptAssetFromRoot(root, CHECKPOINT_TEMPLATE, { preferDist: true }),
      ).toBe("from dist");
      expect(
        readCompactionPromptAssetFromRoot(root, CHECKPOINT_TEMPLATE, { preferDist: false }),
      ).toBe("from source");
    });
  });

  it("falls through to the other location rather than failing", () => {
    withTempRoot((root) => {
      writeAsset(root, compactionAssetRelativePaths(CHECKPOINT_TEMPLATE).source, "only source");
      expect(
        readCompactionPromptAssetFromRoot(root, CHECKPOINT_TEMPLATE, { preferDist: true }),
      ).toBe("only source");
    });
  });

  it("names the missing or empty asset", () => {
    withTempRoot((root) => {
      expect(() => readCompactionPromptAssetFromRoot(root, CHECKPOINT_TEMPLATE)).toThrow(
        `compaction_prompt_asset_unavailable:${CHECKPOINT_TEMPLATE}`,
      );
      writeAsset(root, compactionAssetRelativePaths(CHECKPOINT_TEMPLATE).source, "   \n  ");
      expect(() => readCompactionPromptAssetFromRoot(root, CHECKPOINT_TEMPLATE)).toThrow(
        `compaction_prompt_asset_empty:${CHECKPOINT_TEMPLATE}`,
      );
    });
  });
});

describe("rendered prompt still matches the validated contract", () => {
  // The asset holds prose; the code holds the grammar the validators enforce.
  // These assert the injected halves actually reach the model, because a
  // template that silently lost one would produce a plausible prompt whose
  // every response then failed validation.
  it("injects the headings, marker and target the validators depend on", () => {
    const prompt = renderCanonicalCompactionSystemInstruction({ variant: "initial" });
    expect(prompt.startsWith("easy-compaction-purpose:v2")).toBe(true);
    expect(prompt).toContain("## Goal\n## Progress\n## Decisions");
    expect(prompt).toContain("Aim for approximately 10,000 tokens");
    expect(prompt).toContain("Create a new checkpoint from the covered source region.");
    expect(prompt).not.toMatch(/\{[A-Z][A-Z0-9_]*\}/u);
  });

  it("keeps the literal citation example intact through substitution", () => {
    const prompt = renderCanonicalCompactionSystemInstruction({ variant: "initial" });
    expect(prompt).toContain(
      '- <fact> {"fromEntryId":"<first marker id>","toEntryId":"<last marker id>"}',
    );
  });

  it("renders each variant's own instruction", () => {
    expect(renderCanonicalCompactionSystemInstruction({ variant: "update" })).toContain(
      "Update <previous-summary> as prior task state",
    );
    expect(renderCanonicalCompactionSystemInstruction({ variant: "merge" })).toContain(
      "Merge the supplied checkpoint fragments",
    );
    expect(renderCanonicalCompactionSystemInstruction({ variant: "split_turn" })).toContain(
      "Checkpoint this prefix of a split turn",
    );
  });

  it("omits the additional-instructions block cleanly when there is none", () => {
    const prompt = renderCanonicalCompactionSystemInstruction({ variant: "initial" });
    expect(prompt).not.toContain("Additional compaction instructions");
    expect(prompt).not.toContain("\n\n\n");
  });
});
