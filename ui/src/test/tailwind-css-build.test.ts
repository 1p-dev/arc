import path from "node:path";
import postcss from "postcss";
import tailwindcss from "tailwindcss";
import { describe, expect, it } from "vitest";

// T-09607214975c: Tailwind's content globs previously scanned *.test.ts files,
// turning regexes like `/uc-track[^{]*:focus(?!-visible|-within)/` in cards.test.ts
// into a selectorless `{ visibility: visible !important }` rule that caused an
// esbuild `[css-syntax-error]` warning on every UI production build.
describe("tailwind production utilities CSS", () => {
  it("emits no selectorless CSS rules", async () => {
    const configPath = path.resolve(process.cwd(), "tailwind.config.ts");
    const result = await postcss([tailwindcss(configPath)]).process("@tailwind utilities;", {
      from: path.resolve(process.cwd(), "src/index.css"),
    });

    const bareBraceRules = result.css
      .split("\n")
      .map((line, idx) => ({ line: idx + 1, text: line }))
      .filter(({ text }) => /^\s*\{/.test(text));

    expect(bareBraceRules, "selectorless CSS rules trigger esbuild css-syntax-error warnings").toEqual([]);
  }, 30_000);
});
